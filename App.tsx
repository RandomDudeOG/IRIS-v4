
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import * as faceapi from '@vladmandic/face-api';
import { AppState, TranscriptionItem, ApiKey } from './types';
import { IRISSounds, generateUUID } from './utils/audio';
import { liveBackend, BackendEvent } from './iris-brain';
import { initializeBiometrics } from './utils/faces';
import VoiceVisualizer from './components/VoiceVisualizer';
import Settings from './components/Settings';
import ErrorOverlay from './components/ErrorOverlay';
import FaceAuthenticator from './components/FaceAuthenticator';
import LoadingScreen from './components/LoadingScreen';
import { IrisStorage } from './storage/local';
import { GlobalStorage } from './storage/global';

const App: React.FC = () => {
  // UI State - Start in BOOTING
  const [appState, setAppState] = useState<AppState>(AppState.BOOTING);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [transcriptions, setTranscriptions] = useState<TranscriptionItem[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  const [bootStatus, setBootStatus] = useState("INITIALIZING...");
  
  // Data State
  const [referenceDescriptors, setReferenceDescriptors] = useState<faceapi.LabeledFaceDescriptors[]>([]);
  
  // --- STORAGE INTEGRATION ---
  // 1. Load API Keys from Iris Local Storage
  const [apiKeys, setApiKeys] = useState<ApiKey[]>(() => IrisStorage.getApiKeys());
  
  // 2. Load Global Preferences (Sounds) from Global Storage
  const [soundsEnabled, setSoundsEnabled] = useState<boolean>(() => {
    return GlobalStorage.getPreferences().soundsEnabled;
  });
  
  // Local Config
  const [isMuted, setIsMuted] = useState(false);
  const [isCameraActive, setIsCameraActive] = useState(false);
  const [inputMode, setInputMode] = useState<'voice' | 'text'>('voice');
  const [textInput, setTextInput] = useState('');

  // Refs for DOM
  const videoRef = useRef<HTMLVideoElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const apiKeysRef = useRef<ApiKey[]>([]);

  // Sync refs & Storage
  useEffect(() => { 
    apiKeysRef.current = apiKeys; 
    // Save to Iris Storage whenever keys change
    IrisStorage.saveApiKeys(apiKeys);
  }, [apiKeys]);

  useEffect(() => { 
    IRISSounds.setEnabled(soundsEnabled);
    // Save to Global Storage whenever preference changes
    GlobalStorage.updatePreference('soundsEnabled', soundsEnabled);
  }, [soundsEnabled]);

  // --- BOOT SEQUENCE ---
  useEffect(() => {
    const bootSystem = async () => {
      try {
        // Update User Activity in Global Storage
        GlobalStorage.updateLastActive();

        // 0. Cloud Sync (Async, doesn't block boot completely but logs)
        // Checks if token exists and attempts to pull latest faces
        setBootStatus("ESTABLISHING CLOUD UPLINK...");
        const cloudSyncedFaces = await IrisStorage.syncWithCloud();
        if(cloudSyncedFaces) console.log("Cloud Sync Complete: ", cloudSyncedFaces.length);

        // 1. Initialize Biometrics (Heavy lifting)
        const descriptors = await initializeBiometrics((status) => {
          setBootStatus(status);
        });
        
        setReferenceDescriptors(descriptors);
        
        // 2. Short artificial delay for dramatic effect
        setTimeout(() => {
          setAppState(AppState.LOCKED);
          IRISSounds.play('boot');
        }, 1500);

      } catch (err) {
        console.error("Boot failed:", err);
        setErrorMessage("CORE_BOOT_FAILURE: Biometric subsystems unresponsive.");
        setAppState(AppState.ERROR);
      }
    };

    if (appState === AppState.BOOTING) {
      bootSystem();
    }
  }, []); 

  // Backend Subscription
  useEffect(() => {
    const unsubscribe = liveBackend.subscribe((event: BackendEvent) => {
      switch (event.type) {
        case 'STATE_CHANGE':
          console.log("[IRIS-UI] Received State Change:", event.payload);
          // Don't override BOOTING or LOCKED unless explicitly handled
          setAppState(prev => {
             if (prev === AppState.BOOTING || prev === AppState.LOCKED || prev === AppState.ERROR) {
                 return prev;
             }
             return event.payload;
          });
          break;
        case 'TRANSCRIPTION':
          if (event.payload.user || event.payload.ai) {
             setTranscriptions(prev => {
                const next = [...prev];
                if (event.payload.user) next.push({ type: 'user', text: event.payload.user, timestamp: Date.now() });
                if (event.payload.ai) next.push({ type: 'ai', text: event.payload.ai, timestamp: Date.now() });
                return next.slice(-50);
             });
             setTimeout(() => {
                 if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
             }, 100);
          }
          break;
        case 'ERROR':
          setErrorMessage(event.payload);
          setAppState(AppState.ERROR);
          IRISSounds.play('error');
          break;
      }
    });
    return () => unsubscribe();
  }, []);

  // --- HANDLERS ---
  const handleUnlock = () => {
      setAppState(AppState.IDLE);
      IRISSounds.play('boot');
  };

  const getGeminiKey = () => {
      let envKey = "";
      try { envKey = process.env.API_KEY || ""; } catch(e) {}

      // 1. Try Environment Variable (Injected via Vite)
      if (envKey && envKey.length > 5) return envKey;
      
      // 2. Try Local Storage (User entered in Settings)
      const storedKey = IrisStorage.getMasterKey();
      if (storedKey && storedKey.length > 5) return storedKey;
      
      return null;
  };

  const toggleMic = async () => {
      if (appState === AppState.IDLE) {
          const primaryKey = getGeminiKey();
          
          if (!primaryKey) {
              setErrorMessage("NO_NEURAL_KEY: Please configure 'Gemini API Key' in Settings.");
              setAppState(AppState.ERROR);
              return;
          }
          
          await liveBackend.connect(primaryKey, apiKeys);
      } else {
          liveBackend.disconnect();
      }
      IRISSounds.play('toggle');
  };

  const handleSendMessage = () => {
      if (!textInput.trim()) return;
      
      const primaryKey = getGeminiKey();
       if (!primaryKey) {
          setErrorMessage("NO_NEURAL_KEY: Please configure 'Gemini API Key' in Settings.");
          setAppState(AppState.ERROR);
          return;
      }

      liveBackend.sendText(textInput, primaryKey);
      setTextInput('');
      IRISSounds.play('click');
  };

  // Camera Logic
  const startCamera = useCallback(async () => {
    if (!videoRef.current) return;
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 512, height: 512, facingMode: 'user' } });
        videoRef.current.srcObject = stream;
        videoRef.current.onloadedmetadata = () => videoRef.current!.play();
        setIsCameraActive(true);
    } catch (e) {
        console.error("Camera failed", e);
        setErrorMessage("OPTICAL_SENSOR_FAILURE: Camera access denied.");
        setAppState(AppState.ERROR);
    }
  }, []);

  const stopCamera = useCallback(() => {
     if (videoRef.current && videoRef.current.srcObject) {
         const stream = videoRef.current.srcObject as MediaStream;
         stream.getTracks().forEach(t => t.stop());
         videoRef.current.srcObject = null;
         setIsCameraActive(false);
     }
  }, []);

  const toggleCamera = () => {
      if (isCameraActive) stopCamera();
      else startCamera();
      IRISSounds.play('toggle');
  };

  const captureFrame = useCallback(() => {
      if (!videoRef.current || !isCameraActive) return null;
      const canvas = document.createElement('canvas');
      canvas.width = videoRef.current.videoWidth;
      canvas.height = videoRef.current.videoHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(videoRef.current, 0, 0);
      return canvas.toDataURL('image/jpeg', 0.8).split(',')[1];
  }, [isCameraActive]);

  // --- RENDERING ---

  if (appState === AppState.BOOTING) {
      return <LoadingScreen status={bootStatus} />;
  }

  if (appState === AppState.ERROR) {
      return <ErrorOverlay message={errorMessage || "UNKNOWN ERROR"} onReset={() => {
          setErrorMessage(null);
          setAppState(AppState.BOOTING);
          window.location.reload();
      }} />;
  }

  return (
    <div className="relative w-screen h-screen bg-black overflow-hidden font-sans text-cyan-50">
      {/* Hidden Video Element for Face Auth */}
      <video ref={videoRef} className="hidden" muted playsInline />

      {/* BACKGROUND LAYER */}
      <div className="absolute inset-0 z-0">
          <VoiceVisualizer isActive={appState !== AppState.IDLE && appState !== AppState.LOCKED} isSpeaking={appState === AppState.SPEAKING} />
      </div>

      {/* AUTHENTICATION LAYER */}
      {appState === AppState.LOCKED && (
          <FaceAuthenticator 
            isCameraActive={isCameraActive}
            onRequestCamera={startCamera}
            captureFrame={captureFrame}
            referenceDescriptors={referenceDescriptors}
            onAuthenticated={handleUnlock}
            onError={(msg) => console.warn(msg)}
          />
      )}

      {/* MAIN UI LAYER */}
      <div className={`absolute inset-0 z-10 flex flex-col pointer-events-none transition-opacity duration-1000 ${appState === AppState.LOCKED ? 'opacity-0' : 'opacity-100'}`}>
         
         {/* HEADER */}
         <div className="flex justify-between items-start p-6 pointer-events-auto">
             <div className="flex flex-col gap-1">
                 <h1 className="text-2xl font-orbitron font-bold tracking-[0.2em] text-cyan-400 drop-shadow-[0_0_10px_rgba(34,211,238,0.5)]">IRIS</h1>
                 <div className="flex items-center gap-2">
                     <div className={`w-2 h-2 rounded-full ${appState === AppState.IDLE ? 'bg-slate-500' : 'bg-green-500 animate-pulse'}`}></div>
                     <span className="text-[10px] font-mono tracking-widest opacity-70">{appState}</span>
                 </div>
             </div>

             <div className="flex gap-4">
                 <button onClick={toggleCamera} className={`p-3 rounded-full border transition-all hover:scale-110 active:scale-95 ${isCameraActive ? 'border-cyan-500 bg-cyan-500/10 text-cyan-400' : 'border-slate-700 bg-black/50 text-slate-500'}`}>
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z"></path></svg>
                 </button>
                 <button onClick={() => setShowSettings(true)} className="p-3 rounded-full border border-slate-700 bg-black/50 text-slate-400 hover:text-cyan-400 hover:border-cyan-500 transition-all hover:scale-110 active:scale-95">
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"></path><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path></svg>
                 </button>
             </div>
         </div>

         {/* TRANSCRIPTIONS */}
         <div className="flex-1 overflow-hidden relative pointer-events-auto">
             <div className="absolute inset-0 bg-gradient-to-t from-black via-transparent to-transparent pointer-events-none z-10"></div>
             <div ref={scrollRef} className="h-full overflow-y-auto px-6 py-4 space-y-4 custom-scrollbar pb-32">
                 {transcriptions.map((t, i) => (
                     <div key={i} className={`flex ${t.type === 'user' ? 'justify-end' : 'justify-start'} animate-fadeIn`}>
                         <div className={`max-w-[80%] p-4 rounded-2xl backdrop-blur-md border ${t.type === 'user' ? 'bg-cyan-900/20 border-cyan-500/30 text-cyan-50' : 'bg-slate-900/40 border-slate-700/50 text-slate-200'}`}>
                             <p className="text-xs md:text-sm font-mono leading-relaxed">{t.text}</p>
                         </div>
                     </div>
                 ))}
             </div>
         </div>

         {/* FOOTER CONTROLS */}
         <div className="p-6 flex flex-col gap-4 pointer-events-auto bg-gradient-to-t from-black to-transparent">
             {/* Input Mode Toggle */}
             <div className="flex justify-center gap-4">
                 <button onClick={() => setInputMode('voice')} className={`text-[10px] uppercase tracking-widest transition-colors ${inputMode === 'voice' ? 'text-cyan-400 font-bold border-b border-cyan-400' : 'text-slate-600'}`}>Voice Link</button>
                 <button onClick={() => setInputMode('text')} className={`text-[10px] uppercase tracking-widest transition-colors ${inputMode === 'text' ? 'text-cyan-400 font-bold border-b border-cyan-400' : 'text-slate-600'}`}>Text Terminal</button>
             </div>

             <div className="flex items-center justify-center gap-4">
                 {inputMode === 'voice' ? (
                     <button 
                        onClick={toggleMic}
                        className={`w-16 h-16 rounded-full flex items-center justify-center border-2 transition-all duration-500 hover:scale-105 active:scale-95 shadow-[0_0_30px_rgba(0,0,0,0.5)] ${appState !== AppState.IDLE ? 'border-rose-500 bg-rose-500/10 text-rose-500 animate-pulse' : 'border-cyan-500 bg-cyan-500/10 text-cyan-400'}`}
                     >
                         {appState === AppState.CONNECTING ? (
                             <div className="w-6 h-6 border-2 border-current border-t-transparent rounded-full animate-spin"></div>
                         ) : (
                             <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z"></path></svg>
                         )}
                     </button>
                 ) : (
                     <div className="flex w-full max-w-lg gap-2">
                         <input 
                            ref={inputRef}
                            type="text" 
                            value={textInput}
                            onChange={(e) => setTextInput(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && handleSendMessage()}
                            placeholder="ENTER COMMAND..."
                            className="flex-1 bg-slate-900/50 border border-slate-700 rounded-full px-6 py-3 text-sm font-mono text-cyan-400 focus:outline-none focus:border-cyan-500 transition-all placeholder-slate-600"
                         />
                         <button onClick={handleSendMessage} className="p-3 bg-cyan-600/20 border border-cyan-500/30 rounded-full text-cyan-400 hover:bg-cyan-500/30 transition-all">
                             <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M14 5l7 7m0 0l-7 7m7-7H3"></path></svg>
                         </button>
                     </div>
                 )}
             </div>
         </div>
      </div>

      {/* MODALS */}
      {showSettings && (
          <Settings 
            apiKeys={apiKeys}
            onAddKey={(n, v) => setApiKeys([...apiKeys, { id: generateUUID(), name: n, value: v, status: 'active' }])}
            onRemoveKey={(id) => setApiKeys(apiKeys.filter(k => k.id !== id))}
            onClose={() => setShowSettings(false)}
            soundsEnabled={soundsEnabled}
            onToggleSounds={() => setSoundsEnabled(!soundsEnabled)}
            isCameraActive={isCameraActive}
            onToggleCamera={toggleCamera}
          />
      )}
    </div>
  );
};

export default App;
