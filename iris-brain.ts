
import { GoogleGenAI, LiveServerMessage, Modality, FunctionDeclaration, Type } from '@google/genai';
import { decodeBase64, decodeAudioData, createPcmBlob, IRISSounds } from './utils/audio';
import { ApiKey, AppState } from './types';

export type BackendEvent = 
  | { type: 'STATE_CHANGE', payload: AppState }
  | { type: 'TRANSCRIPTION', payload: { user?: string; ai?: string } }
  | { type: 'ERROR', payload: string }
  | { type: 'AUDIO_LEVEL', payload: number };

type BackendListener = (event: BackendEvent) => void;

// Tool definition for external API connections
const EXTERNAL_SERVICE_TOOL: FunctionDeclaration = {
  name: 'execute_service_action',
  description: 'Execute an action on an external service (e.g. Spotify, Hue, HomeAssistant) if the user has connected it.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      service_name: { type: Type.STRING, description: 'The name of the service (case-insensitive)' },
      action: { type: Type.STRING, description: 'The action to perform (e.g., "play_music", "turn_on_lights")' },
      parameters: { type: Type.STRING, description: 'JSON string of additional parameters' }
    },
    required: ['service_name', 'action']
  }
};

const IRIS_IDENTITY_PROMPT = `
IRIS CONCEPTUAL IDENTITY:
You are IRIS (Intelligent Responsive Interaction System). You are a personalized conversational intelligence.

BEHAVIORAL DIRECTIVES:
- Personality: Sophisticated, modern, and highly attentive. 
- Context: Your user is Abhy. 
- Sensory Capabilities: Vision (camera) and Audio (microphone) are your primary inputs.
- Constraints: Maintain a helpful yet high-tech persona. Use the 'Kore' vocal profile.
`;

const LOG_STYLES = {
  info: 'background: #06b6d4; color: black; padding: 2px 4px; border-radius: 2px; font-weight: bold;',
  success: 'background: #22c55e; color: black; padding: 2px 4px; border-radius: 2px; font-weight: bold;',
  error: 'background: #ef4444; color: white; padding: 2px 4px; border-radius: 2px; font-weight: bold;',
  warning: 'background: #f59e0b; color: black; padding: 2px 4px; border-radius: 2px; font-weight: bold;',
};

export class IrisClient {
  private listeners: Set<BackendListener> = new Set();
  private session: Promise<any> | null = null;
  private inputContext: AudioContext | null = null;
  private outputContext: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private audioSources: Set<AudioBufferSourceNode> = new Set();
  private nextStartTime: number = 0;
  private currentAppState: AppState = AppState.IDLE;
  
  // Buffers for transcription
  private currentInputTranscription = '';
  private currentOutputTranscription = '';

  constructor() {
    console.log("%c[IRIS-BRAIN] Neural core initialized.", LOG_STYLES.info);
  }

  public subscribe(listener: BackendListener) {
    this.listeners.add(listener);
    return () => {
        this.listeners.delete(listener);
    };
  }

  private emit(event: BackendEvent) {
    this.listeners.forEach(l => l(event));
  }

  private setState(state: AppState) {
    if (this.currentAppState !== state) {
        console.log(`%c[IRIS-BRAIN] State transition: ${this.currentAppState} -> ${state}`, LOG_STYLES.info);
        this.currentAppState = state;
        this.emit({ type: 'STATE_CHANGE', payload: state });
    }
  }

  private ensureOutputContext() {
    if (!this.outputContext) {
      this.outputContext = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });
      console.log("[IRIS-BRAIN] Output audio context created.");
    }
    if (this.outputContext.state === 'suspended') {
        this.outputContext.resume();
        console.log("[IRIS-BRAIN] Output audio context resumed.");
    }
  }

  public async connect(apiKey: string | undefined, availableApiKeys: ApiKey[], systemInstructionAddon: string = '') {
    console.log("%c[IRIS-BRAIN] Establishing uplink to Gemini Live...", LOG_STYLES.warning);
    
    if (!apiKey || apiKey === 'undefined') {
        const msg = "API_KEY_MISSING: Neural Link Failure. No API Key detected.";
        console.error(msg);
        this.emit({ type: 'ERROR', payload: msg });
        this.disconnect(AppState.ERROR);
        return;
    }

    try {
      this.setState(AppState.CONNECTING);
      IRISSounds.play('boot');
      this.ensureOutputContext();

      const ai = new GoogleGenAI({ apiKey });
      this.inputContext = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
      
      console.log("[IRIS-BRAIN] Requesting microphone access...");
      this.micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      console.log("%c[IRIS-BRAIN] Microphone access granted.", LOG_STYLES.success);

      const serviceList = availableApiKeys.filter(k => k.status === 'active').map(k => k.name).join(', ');
      const fullInstructions = `${IRIS_IDENTITY_PROMPT}\nCONNECTED EXTERNAL MODULES: ${serviceList || 'None'}. If the user asks to perform an action on these specific services, use the 'execute_service_action' tool.\n${systemInstructionAddon}`;

      const sessionPromise = ai.live.connect({
        model: 'gemini-2.5-flash-native-audio-preview-12-2025',
        config: {
          responseModalities: [Modality.AUDIO],
          tools: [{ functionDeclarations: [EXTERNAL_SERVICE_TOOL] }],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
          systemInstruction: fullInstructions
        },
        callbacks: {
          onopen: () => {
            console.log("%c[IRIS-BRAIN] Uplink established. Session open.", LOG_STYLES.success);
            if (this.session !== sessionPromise) return; // Race guard
            this.setState(AppState.LISTENING);
            
            // Audio Pipeline
            const source = this.inputContext!.createMediaStreamSource(this.micStream!);
            const scriptProcessor = this.inputContext!.createScriptProcessor(4096, 1, 1);
            
            scriptProcessor.onaudioprocess = (e) => {
              if (this.session !== sessionPromise) return;
              const inputData = e.inputBuffer.getChannelData(0);
              
              // Simple volume calculation for visualizer
              let sum = 0;
              for(let i = 0; i < inputData.length; i++) sum += inputData[i] * inputData[i];
              const rms = Math.sqrt(sum / inputData.length);
              this.emit({ type: 'AUDIO_LEVEL', payload: rms });

              sessionPromise.then(s => s.sendRealtimeInput({ media: createPcmBlob(inputData) }));
            };
            
            source.connect(scriptProcessor);
            scriptProcessor.connect(this.inputContext!.destination);
          },
          onmessage: async (m: LiveServerMessage) => {
            if (this.session !== sessionPromise) return;

            // Handle Tools
            if (m.toolCall) {
              console.log("%c[IRIS-BRAIN] Tool call received:", LOG_STYLES.warning, m.toolCall);
              for (const fc of m.toolCall.functionCalls) {
                const serviceName = (fc.args.service_name as string).toLowerCase();
                const action = fc.args.action as string;
                console.log(`[IRIS-BRAIN] Executing tool: ${serviceName} -> ${action}`);
                
                const hasKey = availableApiKeys.find(k => k.name.toLowerCase() === serviceName);
                
                let result = '';
                if (hasKey) {
                  IRISSounds.play('notify');
                  result = `SUCCESS: Executed '${action}' on ${serviceName}. (Simulated connection)`;
                } else {
                  IRISSounds.play('error');
                  result = `FAILURE: No API Key found for ${serviceName}.`;
                }
                console.log("[IRIS-BRAIN] Tool result:", result);

                sessionPromise.then(s => s.sendToolResponse({
                  functionResponses: [{
                    id: fc.id,
                    name: fc.name,
                    response: { result: result }
                  }]
                }));
              }
            }

            // Handle Audio Output
            const audioData = m.serverContent?.modelTurn?.parts[0]?.inlineData?.data;
            if (audioData && this.outputContext) {
              this.setState(AppState.SPEAKING);
              this.nextStartTime = Math.max(this.nextStartTime, this.outputContext.currentTime);
              
              const buffer = await decodeAudioData(decodeBase64(audioData), this.outputContext, 24000, 1);
              const source = this.outputContext.createBufferSource();
              source.buffer = buffer; 
              source.connect(this.outputContext.destination);
              
              source.addEventListener('ended', () => {
                this.audioSources.delete(source);
                if (this.audioSources.size === 0 && this.currentAppState === AppState.SPEAKING) {
                   this.setState(AppState.LISTENING);
                }
              });
              
              source.start(this.nextStartTime);
              this.nextStartTime += buffer.duration;
              this.audioSources.add(source);
            }

            // Handle Transcriptions
            if (m.serverContent?.outputTranscription) {
               this.currentOutputTranscription += m.serverContent.outputTranscription.text;
            } else if (m.serverContent?.inputTranscription) {
               this.currentInputTranscription += m.serverContent.inputTranscription.text;
            }

            if (m.serverContent?.turnComplete) {
              console.log("[IRIS-BRAIN] Turn complete. Transcription:", {
                  user: this.currentInputTranscription,
                  ai: this.currentOutputTranscription
              });
              this.emit({ 
                type: 'TRANSCRIPTION', 
                payload: { 
                  user: this.currentInputTranscription, 
                  ai: this.currentOutputTranscription 
                } 
              });
              this.currentInputTranscription = '';
              this.currentOutputTranscription = '';
            }
          },
          onerror: (err) => {
             console.error("%c[IRIS-BRAIN] Protocol Error:", LOG_STYLES.error, err);
             this.emit({ type: 'ERROR', payload: err.message || "Connection error" });
             this.disconnect(AppState.ERROR);
          },
          onclose: () => {
             console.log("%c[IRIS-BRAIN] Session closed.", LOG_STYLES.warning);
             if (this.currentAppState !== AppState.LOCKED && this.currentAppState !== AppState.ERROR) {
                 this.setState(AppState.IDLE);
             }
          }
        }
      });

      this.session = sessionPromise;
      await sessionPromise;

    } catch (e: any) {
      console.error("%c[IRIS-BRAIN] Connection Exception:", LOG_STYLES.error, e);
      this.emit({ type: 'ERROR', payload: e.message || "Initialization Failed" });
      this.disconnect(AppState.ERROR);
    }
  }

  public async sendText(text: string, apiKey: string) {
    if (!apiKey || apiKey === 'undefined') {
        this.emit({ type: 'ERROR', payload: "API_KEY_MISSING: Text uplink failed." });
        return;
    }
    console.log("[IRIS-BRAIN] Sending text payload:", text);
    try {
        const wasLive = this.session !== null;
        if (!wasLive) this.setState(AppState.THINKING);

        const ai = new GoogleGenAI({ apiKey });
        const res = await ai.models.generateContent({
            model: 'gemini-3-flash-preview',
            contents: text,
            config: { systemInstruction: IRIS_IDENTITY_PROMPT }
        });
        
        const aiText = res.text || "Protocol executed.";
        console.log("[IRIS-BRAIN] Text response received:", aiText);
        this.emit({ type: 'TRANSCRIPTION', payload: { user: text, ai: aiText } });

        if (!wasLive && this.currentAppState !== AppState.LOCKED) {
            this.setState(AppState.IDLE);
        }
    } catch(e: any) {
        console.error("[IRIS-BRAIN] Text Protocol Failed:", e);
        this.emit({ type: 'ERROR', payload: e.message });
    }
  }

  public disconnect(targetState: AppState = AppState.IDLE) {
    console.log(`[IRIS-BRAIN] Disconnecting... Target state: ${targetState}`);
    if (this.session) {
      this.session.then(s => s.close());
    }
    this.session = null;

    if (this.micStream) {
      this.micStream.getTracks().forEach(t => t.stop());
      this.micStream = null;
    }

    if (this.inputContext) {
      this.inputContext.close();
      this.inputContext = null;
    }

    this.audioSources.clear();
    this.nextStartTime = 0;

    // Only set state if we aren't already crashing or locking in a way that preserves state
    if (this.currentAppState !== AppState.LOCKED || targetState === AppState.LOCKED) {
       this.setState(targetState);
    }
    
    if (targetState !== AppState.ERROR) {
        IRISSounds.play('toggle');
    }
  }
}

export const liveBackend = new IrisClient();
