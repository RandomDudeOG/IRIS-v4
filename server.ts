
import express from 'express';
import cors from 'cors';
import { google } from 'googleapis';
import { Readable } from 'stream';
import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';

// --- CONFIGURATION ---
dotenv.config();
const app = express();
const PORT = parseInt(process.env.PORT || '5174', 10);
const SCOPES = ['https://www.googleapis.com/auth/drive'];

// Path to physical file (Priority 2)
// In CommonJS (ts-node default), __dirname is available globally.
const KEY_FILE_PATH = path.join(__dirname, 'service-account.json');

// --- MIDDLEWARE ---
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '50mb' }) as any);

// --- TYPES ---
interface FolderCache {
  root: string | null;
  faces: string | null;
    images: string | null;
    embeddings: string | null;
    metadata: string | null;
}

interface BiometricMatch {
  match: boolean;
  faceId?: string;
  confidence: number;
  explanation: string;
}

// --- GLOBAL STATE ---
let driveClient: any = null;
let authError: string | null = null;
// Cache descriptors in memory to speed up matching (syncs with Drive on changes)
let descriptorCache: Map<string, number[]> = new Map(); 

const FOLDER_CACHE: FolderCache = {
  root: null,
  faces: null,
  images: null,
  embeddings: null,
  metadata: null
};

// --- INITIALIZATION ---
function initializeGoogleAuth() {
  try {
    let auth;

    // 1. Try Environment Variable (Best for deployment/no-file setups)
    if (process.env.SERVICE_ACCOUNT_JSON) {
      console.log('[AUTH] Attempting to load credentials from SERVICE_ACCOUNT_JSON env var...');
      const credentials = JSON.parse(process.env.SERVICE_ACCOUNT_JSON);
      auth = new google.auth.GoogleAuth({ credentials, scopes: SCOPES });
    } 
    // 2. Try Physical File (Best for local dev)
    else if (fs.existsSync(KEY_FILE_PATH)) {
      console.log('[AUTH] Loading credentials from service-account.json file...');
      auth = new google.auth.GoogleAuth({ keyFile: KEY_FILE_PATH, scopes: SCOPES });
    } 
    else {
      throw new Error("No credentials found (Env Var or File)");
    }

    driveClient = google.drive({ version: 'v3', auth });
    console.log('[AUTH] Service Account initialized successfully.');
    authError = null; // Clear any previous errors

  } catch (e: any) {
    const msg = "[WARNING] Service Account Credentials Missing.";
    console.warn(`\n${msg}`);
    console.warn("Backend starting in OFFLINE MODE. Drive operations will fail.");
    console.warn("Fix: Add 'service-account.json' to backend/ OR set SERVICE_ACCOUNT_JSON env var.\n");
    authError = `Auth Init Failed: ${e.message}`;
  }
}

// --- GEMINI REASONING ---
async function geminiReasoning(distance: number, threshold: number, faceId: string | null): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return "Match calculated mathematically (Gemini Key missing for reasoning).";

  const prompt = `
    Role: Biometric Security Auditor.
    Task: Analyze a face recognition result.
    Data:
    - Euclidean Distance: ${distance.toFixed(4)}
    - Strict Threshold: ${threshold}
    - Matched ID: ${faceId || "NONE"}
    
    Logic:
    - Distance < Threshold means a MATCH.
    - Distance > Threshold means NO MATCH.
    - Lower distance = Higher confidence.
    
    Output:
    Provide a 1-sentence secure system log explanation of this result. 
    Example: "Identity verified with 98% confidence based on vector proximity."
  `;

  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
    });
    const data = await response.json();
    return data.candidates?.[0]?.content?.parts?.[0]?.text || "Verification complete.";
  } catch (e) {
    console.error("Gemini Reasoning Failed:", e);
    return "Verification complete (Reasoning unavailable).";
  }
}

// --- DRIVE HELPERS ---
async function checkAuth() {
    if (authError) throw new Error(authError);
    if (!driveClient) throw new Error("Drive unavailable");
}

async function findOrCreateFolder(name: string, parentId?: string | null): Promise<string> {
  await checkAuth();
  const q = `mimeType='application/vnd.google-apps.folder' and name='${name}' and trashed=false ${parentId ? `and '${parentId}' in parents` : ''}`;
  const res = await driveClient.files.list({ q, fields: 'files(id, name)' });

  if (res.data.files?.length > 0) return res.data.files[0].id!;

  const fileMetadata: any = { name, mimeType: 'application/vnd.google-apps.folder' };
  if (parentId) fileMetadata.parents = [parentId];

  const file = await driveClient.files.create({ requestBody: fileMetadata, fields: 'id' });
  return file.data.id!;
}

async function ensureFolderStructure(): Promise<FolderCache> {
  await checkAuth();
  if (FOLDER_CACHE.metadata) return FOLDER_CACHE;

  // Structure: IRIS -> Faces -> [images, embeddings, metadata]
  FOLDER_CACHE.root = await findOrCreateFolder('IRIS');
  FOLDER_CACHE.faces = await findOrCreateFolder('Faces', FOLDER_CACHE.root);
  
  // Parallel creation of subfolders
  const [img, emb, meta] = await Promise.all([
    findOrCreateFolder('images', FOLDER_CACHE.faces),
    findOrCreateFolder('embeddings', FOLDER_CACHE.faces),
    findOrCreateFolder('metadata', FOLDER_CACHE.faces)
  ]);

  FOLDER_CACHE.images = img;
  FOLDER_CACHE.embeddings = emb;
  FOLDER_CACHE.metadata = meta;
  
  return FOLDER_CACHE;
}

async function uploadFile(name: string, folderId: string, mimeType: string, content: Buffer | string) {
  await checkAuth();
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const stream = Readable.from(buffer);

  await driveClient.files.create({
    requestBody: { name, parents: [folderId] },
    media: { mimeType, body: stream },
  });
}

// --- CACHE SYNC ---
// Downloads all embeddings from Drive to memory for fast matching
async function syncDescriptorCache() {
  try {
    if (authError) return;
    const folders = await ensureFolderStructure();
    const q = `'${folders.embeddings}' in parents and trashed=false`;
    const res = await driveClient.files.list({ q, fields: 'files(id, name)', pageSize: 1000 });
    
    descriptorCache.clear();
    
    for (const file of (res.data.files || [])) {
        try {
            const fileData = await driveClient.files.get({ fileId: file.id, alt: 'media' }, { responseType: 'arraybuffer' });
            // Use global Buffer
            const json = JSON.parse(Buffer.from(fileData.data).toString());
            if (json.descriptor) {
                // Determine ID from filename or JSON content
                const faceId = file.name.replace('.json', '');
                descriptorCache.set(faceId, json.descriptor);
            }
        } catch (err) {
            console.warn(`Failed to cache ${file.name}`);
        }
    }
    console.log(`[CACHE] Synced ${descriptorCache.size} face templates.`);
  } catch (e) {
    console.error("[CACHE] Sync failed:", e);
  }
}

// --- BIOMETRIC MATH ---
function euclideanDistance(desc1: number[], desc2: number[]): number {
  if (desc1.length !== desc2.length) return 1.0;
  let sum = 0;
  for (let i = 0; i < desc1.length; i++) {
    const diff = desc1[i] - desc2[i];
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

// --- ROUTES ---

// 1. STATUS
app.get('/api/status', async (req, res) => {
  if (authError) return res.json({ status: 'ERROR', message: authError });
  try {
    const folders = await ensureFolderStructure();
    res.json({ status: 'ONLINE', folders, cachedFaces: descriptorCache.size });
  } catch (error: any) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
});

// 2. LIST FACES
app.get('/api/faces', async (req, res) => {
  try {
    await checkAuth();
    // Return keys from cache as the source of truth
    const faces = Array.from(descriptorCache.keys()).map(id => ({ id }));
    res.json({ faces });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// 3. IDENTIFY (MATCHING STEP)
// Step 4 of Pipeline: Frontend sends descriptor, Backend matches & uses Gemini for reasoning
app.post('/api/identify', async (req, res) => {
  const { descriptor } = req.body; // Array of numbers
  if (!descriptor || !Array.isArray(descriptor)) {
    res.status(400).json({ error: "Invalid descriptor" });
    return;
  }

  // A. Mathematical Matching (Fast)
  let bestMatchId: string | null = null;
  let bestDistance = 1.0;
  const THRESHOLD = 0.5; // Standard strictness for 128D vectors

  for (const [id, storedDesc] of descriptorCache.entries()) {
    const dist = euclideanDistance(descriptor, storedDesc);
    if (dist < bestDistance) {
      bestDistance = dist;
      bestMatchId = id;
    }
  }

  const isMatch = bestDistance < THRESHOLD;
  
  // B. Gemini Reasoning (Slow/Smart)
  const explanation = await geminiReasoning(bestDistance, THRESHOLD, isMatch ? bestMatchId : null);

  // C. Response
  const response: BiometricMatch = {
    match: isMatch,
    faceId: isMatch ? bestMatchId! : undefined,
    confidence: Math.max(0, 1 - bestDistance),
    explanation
  };

  res.json(response);
});

// 4. ENROLL (INTAKE STEP)
// Step 1 & 2 of Pipeline: Intake -> Save to specific folders
app.post('/api/faces', async (req, res) => {
  const { id, imageBase64, descriptor, timestamp } = req.body;
  
  if (!id || !imageBase64 || !descriptor) {
    res.status(400).json({ error: 'Missing required fields' });
    return;
  }

  try {
    const folders = await ensureFolderStructure();
    console.log(`[INTAKE] Enrolling face: ${id}`);

    // 1. Save Image -> Faces/images/
    const imgBuffer = Buffer.from(imageBase64, 'base64');
    await uploadFile(`${id}.jpg`, folders.images!, 'image/jpeg', imgBuffer);

    // 2. Save Embedding -> Faces/embeddings/
    const embedData = JSON.stringify({ id, descriptor });
    await uploadFile(`${id}.json`, folders.embeddings!, 'application/json', embedData);

    // 3. Save Metadata -> Faces/metadata/
    const metaData = JSON.stringify({ id, timestamp, created: new Date().toISOString() });
    await uploadFile(`${id}.json`, folders.metadata!, 'application/json', metaData);

    // 4. Update Cache
    descriptorCache.set(id, descriptor);

    res.json({ success: true, id });
  } catch (error: any) {
    console.error('[INTAKE] Failed:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// 5. DELETE FACE
app.delete('/api/faces/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await checkAuth();
    const folders = await ensureFolderStructure();
    console.log(`[DELETE] Removing face: ${id}`);

    // Find and delete files in all 3 subfolders
    const q = `name contains '${id}' and (` +
              `'${folders.images}' in parents or ` +
              `'${folders.embeddings}' in parents or ` +
              `'${folders.metadata}' in parents) and trashed=false`;
              
    const filesRes = await driveClient.files.list({ q });

    if (filesRes.data.files && filesRes.data.files.length > 0) {
      await Promise.all(filesRes.data.files.map((f: any) => 
        driveClient.files.delete({ fileId: f.id })
      ));
      
      // Update Cache
      descriptorCache.delete(id);
      
      res.json({ success: true, deletedCount: filesRes.data.files.length });
    } else {
      res.status(404).json({ error: 'No files found to delete' });
    }
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- BOOT ---
initializeGoogleAuth();
// Bind to 0.0.0.0 for reliability
app.listen(PORT, '0.0.0.0', async () => {
  console.log(`\n--------------------------------------------------`);
  console.log(`IRIS BACKEND: SECURE STORAGE & REASONING`);
  console.log(`URL:     http://localhost:${PORT}`);
  console.log(`Status:  ${authError ? '⚠️ OFFLINE (Missing Credentials)' : 'ONLINE'}`);
  console.log(`Structure: Faces/{images, embeddings, metadata}`);
  console.log(`--------------------------------------------------\n`);
  
  // Initial Sync
  if (!authError) await syncDescriptorCache();
});
