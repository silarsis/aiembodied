/** IPC contract for choosing a wake word and training new ones (see wake-word-trainer.ts). */

export interface WakeWordMetrics {
  /** Share of held-out synthetic "wake word" clips detected (openWakeWord's validation). */
  recall?: number;
  /** False wakes per hour on openWakeWord's ~11 h of general audio. */
  falsePositivesPerHour?: number;
  accuracy?: number;
}

export interface WakeWordModelInfo {
  /** What WAKE_WORD_MODEL / the wakeWord setting takes: a bundled name or an .onnx path. */
  id: string;
  label: string;
  source: 'bundled' | 'trained';
  /** The phrase it was trained on (trained models). */
  phrase?: string;
  metrics?: WakeWordMetrics;
  trainedAt?: string;
}

export type WakeWordTrainingStage = 'setup' | 'download' | 'generate' | 'extra' | 'augment' | 'train';

export interface WakeWordTrainingJob {
  phrase: string;
  slug: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  stage: WakeWordTrainingStage | null;
  /** 0–1 within the stage. */
  stageProgress: number;
  /** 0–1 over generate → train (setup and downloads are not counted). */
  overall: number;
  message: string;
  startedAt: number;
  finishedAt?: number;
  error?: string;
  /** The finished model's id, to select it. */
  modelId?: string;
  metrics?: WakeWordMetrics;
}

export interface WakeWordTrainingStatus {
  /** Whether this machine can train: Windows with the WSL distro and the training scripts. */
  available: boolean;
  /** Why training is unavailable. */
  reason?: string;
  /** The training tools are installed in WSL (the first run installs them). */
  installed: boolean;
  /** The ~20 GB of training data is downloaded (the first run downloads it). */
  dataReady: boolean;
  job: WakeWordTrainingJob | null;
}

export interface WakeWordTrainingRequest {
  phrase: string;
  /** Extra phrases that sound close and should not wake her; common ones are added automatically. */
  nearMisses?: string[];
}
