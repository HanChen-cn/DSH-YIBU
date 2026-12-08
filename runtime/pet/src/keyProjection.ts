import { HEADROOM, fullScene, type Character } from './bearScene';
import { createKeycapProjection, type KeyPlacement } from './keyboard';

const maxProjections = 6;

export function showKeyProjection(layer: HTMLElement, key: KeyPlacement, character: Character, devicesFacePet: boolean): void {
  const { canvas, center, width, light } = createKeycapProjection(key, character, devicesFacePet);
  const origin = document.createElement('span');
  origin.className = 'key-projection-origin';
  origin.style.left = `${center.x / fullScene.width * 100}%`;
  // 舞台 = fullScene（顶部预留带 + 场景），换算到全画布百分比
  origin.style.top = `${(center.y + HEADROOM) / fullScene.height * 100}%`;
  origin.style.setProperty('--key-width', String(key.width));
  origin.style.setProperty('--keycap-width', `${width / fullScene.width * 100}cqw`);
  if (key.code === 'Space') origin.style.setProperty('--keycap-scale', '1.35');
  if (character === '一二') {
    origin.style.setProperty('--beam', light.released);
    origin.style.setProperty('--beam-shadow', light.pressed);
  }
  const beam = document.createElement('span');
  beam.className = 'key-projection-beam';
  canvas.className = 'projected-keycap';
  canvas.addEventListener('animationend', () => origin.remove(), { once: true });
  origin.append(beam, canvas);
  if (layer.childElementCount >= maxProjections) layer.firstElementChild?.remove();
  layer.append(origin);
}
