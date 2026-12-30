// Decodes camera JPEGs off the main thread. One job at a time; source.js keeps only the newest pending frame.
self.onmessage = async (e) => {
  const { id, jpeg } = e.data;
  try {
    const bitmap = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' }), {
      colorSpaceConversion: 'none', premultiplyAlpha: 'none',
    });
    self.postMessage({ id, bitmap }, [bitmap]);
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
