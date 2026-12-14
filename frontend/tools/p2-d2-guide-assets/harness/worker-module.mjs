import { installGuideWorker } from './worker-core.js';
import * as vision from '/assets/mediapipe/vision_bundle.mjs';

installGuideWorker(vision, true);
