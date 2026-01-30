
/**
 * IRIS BACKEND SERVER
 * -------------------
 * Node.js Express server for secure Google Drive biometric storage.
 * 
 * SETUP:
 * 1. Place 'service-account.json' in this folder.
 * 2. npm install express cors googleapis body-parser dotenv
 * 3. node server.js
 */

const express = require('express');
const cors = require('cors');
const { google } = require('googleapis');
const bodyParser = require('body-parser');
const stream = require('stream');
const path = require('path');
const fs = require('fs');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// --- MIDDLEWARE ---
app.use(cors()); // Allow all origins for dev
app.use(bodyParser.json({ limit: '50mb' }));

// --- CONFIGURATION ---
const KEY_FILE_PATH = path.join(__dirname, 'service-account.json');
const SCOPES = ['https://www.googleapis.com/auth/drive'];

// --- VALIDATION ---
if (!fs.existsSync(KEY_FILE_PATH)) {
  console.error('\x1b[31m%s\x1b[0m', "[CRITICAL] 'service-account.json' missing!");
  console.error("Please place your Google Service Account JSON key in the backend directory.");
  process.exit(1);
}

// --- AUTHENTICATION ---
const auth = new google.auth.GoogleAuth({
  keyFile: KEY_FILE_PATH,
  scopes: SCOPES,
});

const drive = google.drive({ version: 'v3', auth });

// --- DRIVE HELPERS ---

// Cache IDs to minimize API calls
let FOLDER_CACHE = {
  root: null,
  faces: null,
  embeddings: null,
  metadata: null
};

async function findOrCreateFolder(name, parentId = null) {
  try {
    const query = `mimeType='application/vnd.google-apps.folder' and name='${name}' and trashed=false ${parentId ? `and '${parentId}' in parents` : ''}`;
    
    const res = await drive.files.list({
      q: query,
      fields: 'files(id, name)',
    });

    if (res.data.files.length > 0) {
      return res.data.files[0].id;
    }

    console.log(`[DRIVE] Creating folder: ${name}`);
    const fileMetadata = {
      name,
      mimeType: 'application/vnd.google-apps.folder',
      parents: parentId ? [parentId] : undefined,
    };

    const file = await drive.files.create({
      requestBody: fileMetadata,
      fields: 'id',
    });
    return file.data.id;
  } catch (error) {
    console.error(`[DRIVE] Error finding folder ${name}:`, error.message);
    throw error;
  }
}

async function initFileSystem() {
  if (FOLDER_CACHE.metadata) return FOLDER_CACHE;

  console.log("[DRIVE] Initializing File System...");
  FOLDER_CACHE.root = await findOrCreateFolder('IRIS');
  FOLDER_CACHE.faces = await findOrCreateFolder('Faces', FOLDER_CACHE.root);
  FOLDER_CACHE.embeddings = await findOrCreateFolder('embeddings', FOLDER_CACHE.faces);
  FOLDER_CACHE.metadata = await findOrCreateFolder('metadata', FOLDER_CACHE.faces);
  
  console.log("[DRIVE] File System Ready:", FOLDER_CACHE);
  return FOLDER_CACHE;
}

// Helper to stream file content
async function downloadFileContent(fileId) {
  const res = await drive.files.get(
    { fileId, alt: 'media' },
    { responseType: 'arraybuffer' }
  );
  return res.data;
}

// --- ROUTES ---

// 1. STATUS
app.get('/api/status', async (req, res) => {
  try {
    const folders = await initFileSystem();
    res.json({ status: 'ONLINE', folders });
  } catch (error) {
    console.error("Status check failed:", error);
    res.status(500).json({ error: error.message });
  }
});

// 2. LIST FACES (Returns list of face IDs based on embeddings)
app.get('/api/faces', async (req, res) => {
  try {
    const folders = await initFileSystem();
    
    // We treat the 'embeddings' folder as the source of truth for existing IDs
    const q = `'${folders.embeddings}' in parents and trashed=false`;
    const listRes = await drive.files.list({
      q,
      fields: 'files(id, name)',
      pageSize: 1000
    });

    // name is like "UUID.json", we want just "UUID"
    const faces = listRes.data.files.map(f => ({
      id: f.name.replace('.json', ''),
      fileId: f.id 
    }));

    res.json({ faces });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 3. GET SINGLE FACE DATA (For Sync)
app.get('/api/faces/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const folders = await initFileSystem();

    // 1. Find Descriptor JSON
    const jsonQ = `'${folders.embeddings}' in parents and name='${id}.json' and trashed=false`;
    const jsonRes = await drive.files.list({ q: jsonQ });
    if (jsonRes.data.files.length === 0) return res.status(404).json({ error: 'Face not found' });
    
    const descriptorBuffer = await downloadFileContent(jsonRes.data.files[0].id);
    const descriptorData = JSON.parse(Buffer.from(descriptorBuffer).toString());

    // 2. Find Image JPG
    const imgQ = `'${folders.faces}' in parents and name='${id}.jpg' and trashed=false`;
    const imgRes = await drive.files.list({ q: imgQ });
    
    let imageBase64 = '';
    if (imgRes.data.files.length > 0) {
      const imgBuffer = await downloadFileContent(imgRes.data.files[0].id);
      imageBase64 = Buffer.from(imgBuffer).toString('base64');
    }

    res.json({
      id: descriptorData.id,
      timestamp: descriptorData.timestamp,
      descriptor: descriptorData.descriptor,
      image: imageBase64
    });

  } catch (error) {
    console.error(`Error fetching face ${req.params.id}:`, error);
    res.status(500).json({ error: error.message });
  }
});

// 4. UPLOAD FACE
app.post('/api/faces', async (req, res) => {
  try {
    const { id, imageBase64, descriptor, timestamp } = req.body;
    if (!id || !imageBase64 || !descriptor) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    const folders = await initFileSystem();
    console.log(`[UPLOAD] Processing face: ${id}`);

    // A. Upload Image (JPG)
    const buffer = Buffer.from(imageBase64, 'base64');
    const bufferStream = new stream.PassThrough();
    bufferStream.end(buffer);

    await drive.files.create({
      requestBody: {
        name: `${id}.jpg`,
        parents: [folders.faces],
      },
      media: {
        mimeType: 'image/jpeg',
        body: bufferStream,
      },
    });

    // B. Upload Descriptor (JSON)
    const descData = { id, timestamp, descriptor };
    const descStream = new stream.PassThrough();
    descStream.end(JSON.stringify(descData));

    await drive.files.create({
      requestBody: {
        name: `${id}.json`,
        parents: [folders.embeddings],
      },
      media: {
        mimeType: 'application/json',
        body: descStream,
      },
    });

    res.json({ success: true, id });

  } catch (error) {
    console.error("[UPLOAD] Failed:", error);
    res.status(500).json({ error: error.message });
  }
});

// 5. DELETE FACE
app.delete('/api/faces/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const folders = await initFileSystem();
    console.log(`[DELETE] Removing face: ${id}`);

    // Search for any file with this ID in the name (covers .jpg and .json)
    // We scope it to our folders to be safe, or just search globally in our context
    // Ideally check both folders.
    const q = `(name = '${id}.json' and '${folders.embeddings}' in parents) or (name = '${id}.jpg' and '${folders.faces}' in parents)`;
    
    const files = await drive.files.list({ q });

    if (files.data.files.length === 0) {
      return res.status(404).json({ warning: "No files found to delete" });
    }

    await Promise.all(files.data.files.map(file => 
      drive.files.delete({ fileId: file.id })
    ));

    res.json({ success: true });

  } catch (error) {
    console.error("[DELETE] Failed:", error);
    res.status(500).json({ error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`\n--- IRIS BACKEND ONLINE ---`);
  console.log(`Port: ${PORT}`);
  console.log(`Mode: Service Account`);
  console.log(`Key:  ${KEY_FILE_PATH}`);
  console.log(`---------------------------\n`);
});
