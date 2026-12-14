/**
 * Automatic client-side image compressor for LiteMemo.
 * Resizes images to max width 1080px and encodes as WebP (with JPEG fallback).
 */

import {
  MAX_INPUT_IMAGE_BYTES,
  detectImageMimeFromBlob,
  isSvgOrMarkupFile,
  validateImageDimensions,
} from './security.js';

const MAX_WIDTH = 1080;
const WEBP_QUALITY = 0.82;
const JPEG_FALLBACK_QUALITY = 0.84;

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function calcSavingsPercent(originalSize, compressedSize) {
  if (!originalSize || originalSize <= 0) return 0;
  const pct = Math.round(((originalSize - compressedSize) / originalSize) * 100);
  return Math.max(0, Math.min(99, pct));
}

function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err || new Error('이미지를 불러올 수 없습니다.'));
    };
    img.src = url;
  });
}

function canvasToBlob(canvas, mimeType, quality) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

/**
 * Compresses an input File/Blob to max 1080px width WebP.
 * Returns { blob, mimeType, width, height, originalWidth, originalHeight, originalSize, compressedSize, savingsPercent, formatLabel }.
 */
export async function compressImageToWebP(file, options = {}) {
  if (!file || typeof file.size !== 'number' || file.size <= 0) {
    throw new Error('유효한 이미지 파일이 아닙니다.');
  }
  if (file.size > MAX_INPUT_IMAGE_BYTES) {
    throw new Error('이미지 파일 크기가 허용 한도(50MB)를 초과합니다.');
  }
  if (
    String(file.type || '').toLowerCase() === 'image/svg+xml' ||
    (await isSvgOrMarkupFile(file))
  ) {
    throw new Error('보안상 SVG 또는 마크업 파일은 첨부할 수 없습니다.');
  }

  const maxWidth = options.maxWidth || MAX_WIDTH;
  const quality = options.quality || WEBP_QUALITY;
  const originalSize = file.size || 0;

  let source = null;
  let naturalWidth = 0;
  let naturalHeight = 0;
  let shouldCloseBitmap = false;

  if (typeof createImageBitmap === 'function') {
    try {
      source = await createImageBitmap(file, { imageOrientation: 'from-image' });
      naturalWidth = source.width;
      naturalHeight = source.height;
      shouldCloseBitmap = true;
    } catch {
      source = await loadImageElement(file);
      naturalWidth = source.naturalWidth || source.width;
      naturalHeight = source.naturalHeight || source.height;
    }
  } else {
    source = await loadImageElement(file);
    naturalWidth = source.naturalWidth || source.width;
    naturalHeight = source.naturalHeight || source.height;
  }

  let targetWidth = naturalWidth;
  let targetHeight = naturalHeight;
  let canvas;
  try {
    validateImageDimensions(naturalWidth, naturalHeight);

    if (naturalWidth > maxWidth) {
      const ratio = maxWidth / naturalWidth;
      targetWidth = maxWidth;
      targetHeight = Math.max(1, Math.round(naturalHeight * ratio));
    }

    canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;

    const ctx = canvas.getContext('2d', { alpha: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, targetWidth, targetHeight);
  } finally {
    if (shouldCloseBitmap && typeof source?.close === 'function') {
      source.close();
    }
  }

  let blob = await canvasToBlob(canvas, 'image/webp', quality);
  let mimeType = 'image/webp';
  let formatLabel = 'WebP';

  // Fallback for browsers that do not support image/webp canvas encoding
  if (!blob || blob.type !== 'image/webp') {
    blob = await canvasToBlob(canvas, 'image/jpeg', JPEG_FALLBACK_QUALITY);
    mimeType = 'image/jpeg';
    formatLabel = 'JPEG';
  }

  if (!blob) {
    throw new Error('이미지 압축에 실패했습니다.');
  }

  // If the original file was genuinely a tiny WebP smaller than re-encoded AND within maxWidth, keep original
  if (
    naturalWidth <= maxWidth &&
    originalSize > 0 &&
    originalSize < blob.size &&
    (await detectImageMimeFromBlob(file)) === 'image/webp'
  ) {
    blob = file;
    mimeType = 'image/webp';
    formatLabel = 'WebP';
  }

  const compressedSize = blob.size;
  const savingsPercent = calcSavingsPercent(originalSize, compressedSize);

  return {
    blob,
    mimeType,
    formatLabel,
    width: targetWidth,
    height: targetHeight,
    originalWidth: naturalWidth,
    originalHeight: naturalHeight,
    originalSize,
    compressedSize,
    savingsPercent,
  };
}
