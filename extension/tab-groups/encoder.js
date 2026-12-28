// Turns pictures of a tab into H.264 video, in a hidden page that no site can reach. The daemon calls
// patchromeEncode and hears each chunk through the patchromeChunk binding.

// Baseline H.264, which every Chrome decodes, up to about 2 million pixels.
const codec = "avc1.42E02A";
const bitsPerSecond = 8_000_000;
let encoder;
let encodedSize;
let pictureCount = 0;
// The size of the page in each picture, by the time stamp its chunk comes back with.
const pageSizes = new Map();
let queue = Promise.resolve();

function report(message) {
  globalThis.patchromeChunk(JSON.stringify(message));
}

function start(width, height) {
  encoder?.close();
  encodedSize = { width, height };
  encoder = new VideoEncoder({
    output: (chunk) => {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      report({ dataBase64: bytes.toBase64(), isKey: chunk.type === "key", codec, ...pageSizes.get(chunk.timestamp) });
      pageSizes.delete(chunk.timestamp);
    },
    error: (error) => report({ error: String(error) }),
  });
  encoder.configure({
    codec,
    width,
    height,
    bitrate: bitsPerSecond,
    framerate: 60,
    latencyMode: "realtime",
    avc: { format: "annexb" },
  });
}

async function encode(jpegBase64, isKeyWanted, pageSize) {
  const picture = await createImageBitmap(new Blob([Uint8Array.fromBase64(jpegBase64)]));
  // H.264 takes even sizes only, so an odd page loses its last row or column until the sharp picture.
  const width = picture.width & ~1;
  const height = picture.height & ~1;
  const isNewSize = encodedSize?.width !== width || encodedSize.height !== height;
  if (isNewSize) {
    pageSizes.clear();
    start(width, height);
  }
  const timestamp = pictureCount++ * 16_667;
  pageSizes.set(timestamp, pageSize);
  const frame = new VideoFrame(picture, {
    timestamp,
    visibleRect: { x: 0, y: 0, width, height },
  });
  encoder.encode(frame, { keyFrame: isNewSize || isKeyWanted });
  frame.close();
  picture.close();
}

globalThis.patchromeEncode = (jpegBase64, isKeyWanted, pageSize) => {
  queue = queue
    .then(() => encode(jpegBase64, isKeyWanted, pageSize))
    .catch((error) => report({ error: String(error) }));
};
