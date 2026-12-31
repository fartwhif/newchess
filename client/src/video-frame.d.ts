// TypeScript 5.0's DOM library predates VideoFrame. Three.js 0.187 declarations
// reference it even though this client does not use VideoFrameTexture.
declare type VideoFrame = unknown;
