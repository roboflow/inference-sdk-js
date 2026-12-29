/**
 * Roboflow Inference Client
 *
 * Manage Cloud Streaming jobs and use WebRTC with your own Inference Server.
 * Provides WebRTC streaming, HTTP client, and camera utilities.
 */

// Re-export everything from inference-api (main entry point)
export * from './inference-api';

// Re-export WebRTC types for convenience
export type { WebRTCOutputData, WebRTCHooks } from './webrtc-types';

// Export webrtc and streams as namespace objects
import * as webrtc from './webrtc';
import * as streams from './streams';

export { webrtc, streams };
export * from './cloud-streaming';
export * from './cloud-results';
