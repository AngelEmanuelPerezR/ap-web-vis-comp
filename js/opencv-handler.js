// js/opencv-handler.js

/********* ESTADO Y PARÁMETROS GLOBALES *********/
let blinkCount = 0, mouthCount = 0, eyebrowCount = 0;

// --- Parpadeo ---
let eyeState = "open";             // "open" | "closed"
const EYE_CLOSE_FRAMES = 2;
const EYE_OPEN_FRAMES  = 2;
let eyeClosedStreak = 0, eyeOpenStreak = 0;

// --- Boca (abrir→cerrar) ---
let mouthState = "closed";
let mouthOpennessEMA = 0;          // suavizado de la métrica (alto/ancho del hueco)
const THR_OPEN  = 0.13;            // sube si hay falsos positivos; baja si no detecta
const THR_CLOSE = 0.09;            // siempre < THR_OPEN
const EMA_ALPHA = 0.30;
let framesAboveOpen = 0;
let framesBelowClose = 0;
const NEED_ABOVE_OPEN  = 2;        // frames seguidos para abrir
const NEED_BELOW_CLOSE = 2;        // frames seguidos para cerrar

// Estabilización de arranque (evita conteos fantasma al inicio)
const STABILIZE_FRAMES = 10;       // para calibrar; luego puedes subir a 30
let frameIndex = 0;

// --- Cejas ---
let browState = "neutral";         // "neutral" | "raised"
let browBaselineY = null;
const BROW_EMA_ALPHA    = 0.05;
const BROW_MIN_SHIFT_PX = 6;
const BROW_RAISE_FRAMES = 4;
const BROW_NEUTRAL_FRAMES = 4;
let browRaiseStreak = 0, browNeutralStreak = 0;

// Debug overlay
const DEBUG = false;

/********* RUTAS DE CASCADES (si no las expone app.js) *********/
const CASCADES = {
  face:  'assets/cascades/haarcascade_frontalface_default.xml',
  eye:   'assets/cascades/haarcascade_eye.xml',
  // El de boca no es necesario para el conteo; dejamos referencia por si lo usas luego:
  mouth: 'assets/cascades/haarcascade_mcs_mouth.xml'
};

/********* HELPERS *********/
function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }

async function mountCascadeToFS(relPath) {
  const res = await fetch(relPath, { cache: "reload" });
  if (!res.ok) throw new Error(`No se pudo descargar ${relPath} (HTTP ${res.status})`);
  const buf = await res.arrayBuffer();
  const data = new Uint8Array(buf);
  const base = relPath.split('/').pop();
  try { cv.FS_unlink('/' + base); } catch (_) {}
  cv.FS_createDataFile('/', base, data, true, false, false);
  return base; // nombre dentro del FS virtual
}

/********* LÓGICA PRINCIPAL *********/
async function processVideo() {
  // 1) Cargar/usar cascades
  let faceCascade = null, eyeCascade = null;

  // Reutiliza los cascades cargados por app.js si existen
  if (window.faceCascade && !window.faceCascade.empty()) {
    faceCascade = window.faceCascade;
  } else {
    const faceXml = await mountCascadeToFS(CASCADES.face);
    faceCascade = new cv.CascadeClassifier();
    if (!faceCascade.load(faceXml)) throw new Error("No se pudo cargar " + faceXml);
  }

  if (window.eyeCascade && !window.eyeCascade.empty && !window.eyeCascade.empty()) {
    eyeCascade = window.eyeCascade;
  } else {
    const eyeXml = await mountCascadeToFS(CASCADES.eye);
    eyeCascade = new cv.CascadeClassifier();
    if (!eyeCascade.load(eyeXml)) throw new Error("No se pudo cargar " + eyeXml);
  }

  // 2) DOM & Mats
  const video  = document.getElementById("videoInput");
  const canvas = document.getElementById("canvasOutput");
  const ctx    = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;

  const src   = new cv.Mat(H, W, cv.CV_8UC4);
  const gray  = new cv.Mat(H, W, cv.CV_8UC1);
  const blur  = new cv.Mat(H, W, cv.CV_8UC1);
  const grad  = new cv.Mat(); // cejas

  function detect() {
    frameIndex++;

    // Toma el frame y prepara grises
    ctx.drawImage(video, 0, 0, W, H);
    const imageData = ctx.getImageData(0, 0, W, H);
    src.data.set(imageData.data);
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY, 0);
    cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0, 0, cv.BORDER_DEFAULT);

    // === CARAS ===
    const faces = new cv.RectVector();
    faceCascade.detectMultiScale(blur, faces, 1.1, 3, 0);

    for (let i = 0; i < faces.size(); ++i) {
      const face = faces.get(i);
      const fx = face.x, fy = face.y, fw = face.width, fh = face.height;

      // ROI de cara
      const faceGray = blur.roi(face);

      /********* 1) OJOS: PARPADEO *********/
      const eyeTop    = clamp(Math.floor(fh * 0.28), 0, fh-1);
      const eyeBottom = clamp(Math.floor(fh * 0.55), eyeTop+1, fh);
      const eyeBand   = new cv.Rect(0, eyeTop, fw, eyeBottom - eyeTop);
      const eyeROI    = faceGray.roi(eyeBand);

      const eyes = new cv.RectVector();
      const minEye = new cv.Size(Math.max(18, Math.floor(fw * 0.12)), Math.max(10, Math.floor(fh * 0.06)));
      eyeCascade.detectMultiScale(eyeROI, eyes, 1.1, 3, 0, minEye);

      let leftEyeFound = false, rightEyeFound = false;
      for (let e = 0; e < eyes.size(); e++) {
        const r = eyes.get(e);
        const cx = r.x + r.width / 2;
        if (cx < eyeROI.cols / 2) leftEyeFound = true;
        else                      rightEyeFound = true;
      }
      const eyesOpen = (leftEyeFound && rightEyeFound);

      if (eyesOpen) { eyeOpenStreak++; eyeClosedStreak = 0; }
      else          { eyeClosedStreak++; eyeOpenStreak = 0; }

      if (eyeState === "open" && eyeClosedStreak >= EYE_CLOSE_FRAMES) {
        eyeState = "closed";
      }
      if (eyeState === "closed" && eyeOpenStreak >= EYE_OPEN_FRAMES) {
        if (frameIndex > STABILIZE_FRAMES) {
          blinkCount++;
          document.getElementById("blinkCount").textContent = String(blinkCount);
        }
        eyeState = "open";
      }

      // Dibujo banda de ojos
      ctx.strokeStyle = "#00ff00";
      ctx.lineWidth = 2;
      ctx.strokeRect(fx, fy + eyeTop, fw, eyeBottom - eyeTop);

      eyeROI.delete(); eyes.delete();

      /********* 2) BOCA: apertura real (ROI centrado + filtro anti-mentón) *********/
      // ROI más centrado y compacto para evitar barbilla/cuello
      const mouthTopRel = 0.62;      // 62% desde la parte superior de la cara
      const mouthHRel   = 0.24;      // 24% de la altura de la cara
      const mouthLeftRel= 0.20;      // 20% de margen izquierdo dentro de la cara
      const mouthWRel   = 0.60;      // 60% del ancho de la cara

      const mouthTop    = clamp(Math.floor(fh * mouthTopRel), 0, fh-1);
      const mouthHeight = clamp(Math.floor(fh * mouthHRel),   1, fh - mouthTop);
      const mouthLeftX  = clamp(Math.floor(fw * mouthLeftRel),0, fw-1);
      const mouthWidth  = clamp(Math.floor(fw * mouthWRel),   1, fw - mouthLeftX);

      const mouthRectROI = new cv.Rect(mouthLeftX, mouthTop, mouthWidth, mouthHeight);
      const mouthROI = faceGray.roi(mouthRectROI);

      // Preprocesado robusto
      const mouthEq = new cv.Mat();
      cv.equalizeHist(mouthROI, mouthEq);
      const mouthBlur = new cv.Mat();
      cv.GaussianBlur(mouthEq, mouthBlur, new cv.Size(5,5), 0);

      // Binarización (OTSU invertido)
      const mouthBW = new cv.Mat();
      cv.threshold(mouthBlur, mouthBW, 0, 255, cv.THRESH_BINARY_INV | cv.THRESH_OTSU);
      // Fallback (si tienes luces duras, prueba esta línea en lugar de la anterior):
      // cv.adaptiveThreshold(mouthBlur, mouthBW, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY_INV, 11, 2);

      // Morfología para cerrar huecos pequeños
      const k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3,3));
      cv.morphologyEx(mouthBW, mouthBW, cv.MORPH_CLOSE, k);

      // Contornos candidatos
      const contours = new cv.MatVector();
      const hierarchy = new cv.Mat();
      cv.findContours(mouthBW, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);

      // Ignorar blobs pegados al borde inferior/laterales (mentón/cuello)
      let bestIdx = -1, bestScore = 0;
      const borderTol = Math.max(2, Math.floor(mouthBW.rows * 0.04));  // 4% alto
      const sideTol   = Math.max(2, Math.floor(mouthBW.cols * 0.06));  // 6% ancho

      for (let c = 0; c < contours.size(); c++) {
        const cnt = contours.get(c);
        const r = cv.boundingRect(cnt);

        const touchesBottom = (r.y + r.height) >= (mouthBW.rows - borderTol);
        const touchesSide   = (r.x <= sideTol) || ((r.x + r.width) >= (mouthBW.cols - sideTol));
        if (touchesBottom || touchesSide) continue;

        // favorece rectángulos “altos” (boca abierta) con tamaño razonable
        const aspect = r.height / Math.max(r.width, 1);
        const area   = r.width * r.height;
        const score  = aspect * Math.sqrt(area);

        if (score > bestScore) {
          bestScore = score;
          bestIdx = c;
        }
      }

      let aspect = 0;
      if (bestIdx >= 0) {
        const r = cv.boundingRect(contours.get(bestIdx));
        aspect = r.height / Math.max(r.width, 1);

        // Dibuja rect del hueco (coords del frame)
        ctx.strokeStyle = "#ff9800";
        ctx.lineWidth = 2;
        ctx.strokeRect(
          fx + mouthLeftX + r.x,
          fy + mouthTop   + r.y,
          r.width,
          r.height
        );
      } else {
        // sin candidato válido, fuerza métrica baja este frame
        aspect = 0;
      }

      // Suavizado + máquina de estados (contamos al cerrar)
      mouthOpennessEMA = EMA_ALPHA * aspect + (1 - EMA_ALPHA) * mouthOpennessEMA;

      if (mouthState === "closed") {
        if (mouthOpennessEMA > THR_OPEN) {
          framesAboveOpen++;
          if (framesAboveOpen >= NEED_ABOVE_OPEN) {
            mouthState = "open";
            framesAboveOpen = 0;
          }
        } else {
          framesAboveOpen = 0;
        }
      } else { // "open"
        if (mouthOpennessEMA < THR_CLOSE) {
          framesBelowClose++;
          if (framesBelowClose >= NEED_BELOW_CLOSE) {
            mouthState = "closed";
            framesBelowClose = 0;
            if (frameIndex > STABILIZE_FRAMES) {
              mouthCount++;
              const lbl = document.getElementById("mouthCount");
              if (lbl) lbl.textContent = String(mouthCount);
            }
          }
        } else {
          framesBelowClose = 0;
        }
      }

      // ROI general de boca (naranja)
      ctx.strokeStyle = "#ff9800";
      ctx.lineWidth = 2;
      ctx.strokeRect(fx + mouthLeftX, fy + mouthTop, mouthWidth, mouthHeight);

      // DEBUG: muestra métrica y umbrales
      if (DEBUG) {
        ctx.fillStyle = "rgba(255,140,0,0.25)";
        ctx.fillRect(fx + mouthLeftX, fy + mouthTop - 24, 190, 22);
        ctx.fillStyle = "#000";
        ctx.font = "12px monospace";
        ctx.fillText(`asp=${aspect.toFixed(3)} ema=${mouthOpennessEMA.toFixed(3)}`, fx + mouthLeftX + 4, fy + mouthTop - 9);
        ctx.fillText(`O:${THR_OPEN} C:${THR_CLOSE}`, fx + mouthLeftX + 4, fy + mouthTop + mouthHeight + 14);
      }

      // Limpieza boca
      k.delete();
      contours.delete(); hierarchy.delete();
      mouthBW.delete();
      mouthBlur.delete(); mouthEq.delete();
      mouthROI.delete();

      /********* 3) CEJAS (heurística sin landmarks) *********/
      const browTop    = clamp(Math.floor(fh * 0.16), 0, fh-1);
      const browBottom = clamp(Math.floor(fh * 0.32), browTop+1, fh);
      const browBand   = new cv.Rect(0, browTop, fw, browBottom - browTop);
      const browROI    = faceGray.roi(browBand);

      cv.Sobel(browROI, grad, cv.CV_16S, 0, 1, 3, 1, 0, cv.BORDER_DEFAULT);
      const absGrad = new cv.Mat();
      cv.convertScaleAbs(grad, absGrad);

      const rowSums = new Array(absGrad.rows).fill(0);
      for (let r = 0; r < absGrad.rows; r++) {
        let sum = 0;
        for (let col = 0; col < absGrad.cols; col++) {
          sum += absGrad.ucharPtr(r, col)[0];
        }
        rowSums[r] = sum;
      }

      // Índice de fila máximo (borde más fuerte = ceja)
      let browMaxRowIdx = 0, maxVal = -1;
      for (let r = 0; r < rowSums.length; r++) {
        if (rowSums[r] > maxVal) { maxVal = rowSums[r]; browMaxRowIdx = r; }
      }
      const browY = browMaxRowIdx;

      if (browBaselineY === null) {
        browBaselineY = browY;
      } else if (browState === "neutral") {
        browBaselineY = (1 - BROW_EMA_ALPHA) * browBaselineY + BROW_EMA_ALPHA * browY;
      }

      const shift = (browBaselineY - browY);
      const looksRaised = shift > BROW_MIN_SHIFT_PX;

      if (looksRaised) { browRaiseStreak++; browNeutralStreak = 0; }
      else             { browNeutralStreak++; browRaiseStreak = 0; }

      if (browState === "neutral" && browRaiseStreak >= BROW_RAISE_FRAMES) {
        if (frameIndex > STABILIZE_FRAMES) {
          eyebrowCount++;
          document.getElementById("eyebrowCount").textContent = String(eyebrowCount);
        }
        browState = "raised";
      }
      if (browState === "raised" && browNeutralStreak >= BROW_NEUTRAL_FRAMES) {
        browState = "neutral";
      }

      // Dibujo banda cejas y marco cara
      ctx.strokeStyle = "#2196f3";
      ctx.lineWidth = 2;
      ctx.strokeRect(fx, fy + browTop, fw, browBottom - browTop);

      ctx.strokeStyle = "#00ffff";
      ctx.lineWidth = 2;
      ctx.strokeRect(fx, fy, fw, fh);

      if (DEBUG) {
        ctx.fillStyle = "rgba(0,0,0,0.5)";
        ctx.fillRect(10, 10, 380, 74);
        ctx.fillStyle = "#fff";
        ctx.font = "14px monospace";
        ctx.fillText(`mouth aspect EMA=${mouthOpennessEMA.toFixed(3)}`, 18, 34);
        ctx.fillText(`state=${mouthState}  blinks=${blinkCount}  brows=${eyebrowCount}`, 18, 54);
      }

      absGrad.delete();
      browROI.delete();
      faceGray.delete();
    }

    faces.delete();
    requestAnimationFrame(detect);
  }

  detect();
}

// Exponer global (por si el eval lo invoca)
window.processVideo = processVideo;
