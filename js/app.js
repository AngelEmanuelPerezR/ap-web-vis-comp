// js/app.js

// 1) Rutas de los cascades (fallback si no las definiste en index.html)
window.CASCADE_URLS = window.CASCADE_URLS || {
  face:  'assets/cascades/haarcascade_frontalface_default.xml',
  mouth: 'assets/cascades/haarcascade_mcs_mouth.xml'
};

// 2) Utilidad: cargar un cascade dentro del FS virtual de OpenCV
async function loadCascade(url, destName) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`No se pudo descargar ${url} (HTTP ${res.status})`);
  }
  const buf = await res.arrayBuffer();
  const data = new Uint8Array(buf);

  // Escribe el XML en el FS virtual de OpenCV (Emscripten)
  cv.FS_createDataFile('/', destName, data, true, false, false);

  const cls = new cv.CascadeClassifier();
  const ok = cls.load('/' + destName);
  if (!ok || cls.empty()) {
    throw new Error(`Error al cargar ${destName} en OpenCV`);
  }
  return cls;
}

// Variante tolerante a fallos (para cascades opcionales)
async function loadCascadeSafe(url, destName, { required = false } = {}) {
  try {
    return await loadCascade(url, destName);
  } catch (err) {
    console[required ? 'error' : 'warn'](err.message);
    return null;
  }
}

// 3) Cámara (igual que tenías, con ajuste de canvas al tamaño del video)
async function initCamera() {
  const video = document.getElementById('videoInput');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user" }, audio: false
    });
    video.srcObject = stream;
    await new Promise(res => video.onloadedmetadata = res);

    // Canvas al mismo tamaño que el video real
    const canvas = document.getElementById('canvasOutput');
    if (video.videoWidth && video.videoHeight) {
      canvas.width  = video.videoWidth;
      canvas.height = video.videoHeight;
    }

  } catch (err) {
    console.error("Error al acceder a la cámara:", err);
  }
}

// 4) Esperar a que OpenCV esté listo (cuando cv.Mat exista)
function waitForOpenCV() {
  return new Promise(resolve => {
    const check = () => {
      if (typeof cv !== "undefined" && cv.Mat) resolve();
      else setTimeout(check, 100);
    };
    check();
  });
}

// 5) Cargar cascades y luego tu handler, y arrancar el loop
async function startProcessing() {
  try {
    const statusEl = document.getElementById('cvStatus');
    if (statusEl) statusEl.textContent = 'Cargando cascades…';

    // Carga en paralelo: rostro (obligatorio) y boca (opcional)
    const [face, mouth] = await Promise.all([
      loadCascadeSafe(window.CASCADE_URLS.face,  'haarcascade_frontalface_default.xml', { required: true }),
      loadCascadeSafe(window.CASCADE_URLS.mouth, 'haarcascade_mcs_mouth.xml',          { required: false })
    ]);

    // Exponer globalmente para opencv-handler.js
    window.faceCascade  = face;
    window.mouthCascade = mouth;

    console.log('Cascades cargados:', {
      face: !!(face && !face.empty()),
      mouth: !!(mouth && !mouth.empty())
    });
    if (statusEl) statusEl.textContent = 'Cascades listos';

    // Cargar tu lógica principal
    const r = await fetch("js/opencv-handler.js");
    if (!r.ok) throw new Error("No se pudo cargar opencv-handler.js");
    const code = await r.text();

    // Eval para mantener tu arquitectura actual
    eval(code + "\n//# sourceURL=js/opencv-handler.js");

    // Arrancar el procesamiento
    if (typeof processVideo === 'function') {
      if (statusEl) statusEl.textContent = 'Procesando…';
      processVideo();
    } else {
      console.error("processVideo() no está definido en opencv-handler.js");
      if (statusEl) statusEl.textContent = 'Error: processVideo() no encontrado';
    }

  } catch (err) {
    console.error(err);
    const statusEl = document.getElementById('cvStatus');
    if (statusEl) statusEl.textContent = 'Error al iniciar procesamiento';
  }
}

// 6) Secuencia de arranque (igual que tenías)
document.addEventListener("DOMContentLoaded", async () => {
  await initCamera();
  await waitForOpenCV();

  const statusEl = document.getElementById('cvStatus');
  if (statusEl) statusEl.textContent = 'OpenCV listo ✔';

  startProcessing();
});
