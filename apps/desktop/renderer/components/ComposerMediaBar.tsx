import { useEffect, useRef, useState } from 'react';
import { ImagePlus, Mic, Square, X } from 'lucide-react';
import {
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  type ChatImageInput,
  type SupportedImageMime,
} from '@sanctum/contracts';

export interface PendingComposerImage extends ChatImageInput {
  readonly localId: string;
  readonly previewUrl: string;
}

interface ComposerMediaBarProps {
  readonly images: ReadonlyArray<PendingComposerImage>;
  readonly onAddImages: (items: PendingComposerImage[]) => void;
  readonly onRemoveImage: (localId: string) => void;
  readonly onTranscriptReady: (text: string) => void;
  readonly onMediaError: (msg: string) => void;
  readonly disabled?: boolean;
}

const ALLOWED_MIMES = new Set<SupportedImageMime>(['image/png', 'image/jpeg', 'image/webp']);

export async function fileToPendingImage(file: File): Promise<PendingComposerImage | null> {
  if (!ALLOWED_MIMES.has(file.type as SupportedImageMime)) {
    throw new Error('Only PNG, JPEG, and WebP images are supported.');
  }
  if (file.size > MAX_IMAGE_ATTACHMENT_BYTES) {
    throw new Error('Image exceeds the 5 MB limit.');
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('Could not read image file.'));
    reader.readAsDataURL(file);
  });
  const base64 = dataUrl.replace(/^data:[^;]+;base64,/, '');
  return {
    localId: `img_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
    mimeType: file.type as SupportedImageMime,
    base64,
    filename: file.name || 'pasted-image.png',
    previewUrl: dataUrl,
  };
}

export function ComposerMediaBar({
  images,
  onAddImages,
  onRemoveImage,
  onTranscriptReady,
  onMediaError,
  disabled,
}: ComposerMediaBarProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [seconds, setSeconds] = useState(0);

  useEffect(() => {
    if (!recording) {
      setSeconds(0);
      return;
    }
    const id = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, [recording]);

  // Ctrl+Shift+M push-to-talk toggle
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        void toggleRecording();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const remaining = MAX_IMAGES_PER_MESSAGE - images.length;
    if (remaining <= 0) {
      onMediaError(`You can attach up to ${MAX_IMAGES_PER_MESSAGE} images per message.`);
      return;
    }
    const next: PendingComposerImage[] = [];
    for (const file of Array.from(fileList).slice(0, remaining)) {
      try {
        const parsed = await fileToPendingImage(file);
        if (parsed) next.push(parsed);
      } catch (err) {
        onMediaError(err instanceof Error ? err.message : 'Invalid image.');
      }
    }
    if (next.length > 0) onAddImages(next);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const toggleRecording = async () => {
    if (disabled || transcribing) return;
    if (recording && recorderRef.current) {
      recorderRef.current.stop();
      setRecording(false);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      onMediaError('Microphone recording is unavailable in this environment.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : 'audio/ogg';
      const recorder = new MediaRecorder(stream, { mimeType });
      chunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunksRef.current, { type: mimeType });
        chunksRef.current = [];
        if (blob.size === 0) return;
        setTranscribing(true);
        try {
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(String(r.result ?? ''));
            r.onerror = () => reject(new Error('Could not read audio recording.'));
            r.readAsDataURL(blob);
          });
          const audioBase64 = dataUrl.replace(/^data:[^;]+;base64,/, '');
          const res = await window.sanctum?.transcribeVoice({ audioBase64, mimeType });
          if (res?.ok && res.data.text) {
            onTranscriptReady(res.data.text.trim());
          } else {
            onMediaError(
              res?.data.message ??
                'Local speech-to-text sidecar is not running. Configure a local STT URL in Settings.',
            );
          }
        } catch {
          onMediaError('Voice transcription failed.');
        } finally {
          setTranscribing(false);
        }
      };
      recorderRef.current = recorder;
      recorder.start();
      setRecording(true);
    } catch {
      onMediaError('Microphone permission denied or unavailable.');
    }
  };

  return (
    <div className="v24-composer-media-wrap">
      {images.length > 0 && (
        <div className="v24-image-chips" data-testid="composer-image-chips">
          {images.map((img) => (
            <div key={img.localId} className="v24-image-chip">
              <img src={img.previewUrl} alt={img.filename ?? 'Attachment'} className="v24-image-thumb" />
              <span className="v24-image-name">{img.filename}</span>
              <button
                type="button"
                className="v24-image-remove"
                onClick={() => onRemoveImage(img.localId)}
                aria-label={`Remove ${img.filename ?? 'image'}`}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="v24-composer-media-actions">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          multiple
          hidden
          onChange={(e) => void handleFilesSelected(e.target.files)}
          data-testid="composer-image-input"
        />
        <button
          type="button"
          className="v24-media-btn"
          disabled={disabled || images.length >= MAX_IMAGES_PER_MESSAGE}
          onClick={() => fileInputRef.current?.click()}
          aria-label="Attach image"
          title="Attach image (PNG, JPG, WebP)"
          data-testid="composer-attach-image-btn"
        >
          <ImagePlus size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={`v24-media-btn${recording ? ' recording' : ''}`}
          disabled={disabled || transcribing}
          onClick={() => void toggleRecording()}
          aria-label={recording ? 'Stop voice recording' : 'Voice typing (Ctrl+Shift+M)'}
          title={recording ? 'Stop recording' : 'Local voice typing (Ctrl+Shift+M)'}
          data-testid="composer-voice-btn"
        >
          {recording ? <Square size={14} aria-hidden="true" /> : <Mic size={16} aria-hidden="true" />}
          {recording && (
            <span className="v24-rec-timer tabular-nums">
              0:{String(seconds).padStart(2, '0')}
            </span>
          )}
          {transcribing && <span className="v24-rec-timer">...</span>}
        </button>
      </div>
    </div>
  );
}
