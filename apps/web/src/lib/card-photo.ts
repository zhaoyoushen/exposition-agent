/**
 * 把手机拍的或相册里选的照片变成要上传的 JPEG（EA-09；架构师 2026-12-25）：解码、按照片自带的方向摆正、
 * 长边最多 2048 像素、质量 0.85。服务器只收 5 MB 以内的 JPEG，而且不解码图片，所以这些都在手机上做。
 *
 * 重新编码还去掉了原文件里的拍摄地点等附加信息：画布导出的只有像素。
 */

export const CARD_MAX_EDGE = 2048;
export const CARD_QUALITY = 0.85;
/** 和服务器的上限相同（`MAX_CARD_IMAGE_BYTES`）。 */
export const CARD_MAX_BYTES = 5 * 1024 * 1024;

export type CardPhotoProblem = "not_image" | "unusable" | "too_large";

export class CardPhotoError extends Error {
  constructor(readonly problem: CardPhotoProblem) {
    super(problem);
  }
}

/** 缩放后的尺寸：长边不超过上限，不放大。 */
export function cardPhotoSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, CARD_MAX_EDGE / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** 用 `<img>` 解码：浏览器会按照片的方向信息摆正，画到画布上也是正的。 */
function decode(file: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file);
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new CardPhotoError("not_image"));
    image.src = url;
  }).finally(() => URL.revokeObjectURL(url));
}

/** 失败抛 `CardPhotoError`；调用方按 `problem` 写提示，照片不进队列。 */
export async function prepareCardPhoto(file: Blob): Promise<Blob> {
  const image = await decode(file);
  if (!image.naturalWidth || !image.naturalHeight) throw new CardPhotoError("not_image");
  const size = cardPhotoSize(image.naturalWidth, image.naturalHeight);
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const pen = canvas.getContext("2d");
  if (!pen) throw new CardPhotoError("unusable");
  // JPEG 没有透明：先铺白底，透明的图片不会变成黑底。
  pen.fillStyle = "#fff";
  pen.fillRect(0, 0, size.width, size.height);
  pen.drawImage(image, 0, 0, size.width, size.height);
  const photo = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", CARD_QUALITY),
  );
  if (!photo || photo.type !== "image/jpeg") throw new CardPhotoError("unusable");
  if (photo.size > CARD_MAX_BYTES) throw new CardPhotoError("too_large");
  return photo;
}
