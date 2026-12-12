import * as THREE from 'three/webgpu';
import { useGraphics } from './graphicsQuality';

/** r171 的 WebGL 回退后端不传上下文参数，必须在首次取得画布时传入显卡偏好。 */
export function createGameRenderer(canvas: HTMLCanvasElement, antialias: boolean, alpha = false) {
  const powerPreference = useGraphics.getState().preference;
  const forceWebGL = !navigator.gpu;
  if (forceWebGL) canvas.getContext('webgl2', { powerPreference, alpha, antialias: false });
  return new THREE.WebGPURenderer({
    canvas,
    antialias,
    alpha,
    forceWebGL,
    powerPreference: powerPreference === 'default' ? undefined : powerPreference,
  });
}

/** 只读实际场景绑定的设备，浏览器隐藏型号时不借其他画布猜测。 */
export function renderingDevice(renderer: THREE.WebGPURenderer) {
  const backend = renderer.backend as unknown as {
    isWebGPUBackend?: boolean;
    device?: { adapterInfo?: { description?: string; vendor?: string; architecture?: string } };
    gl?: WebGL2RenderingContext;
  };
  if (backend.isWebGPUBackend) {
    const info = backend.device?.adapterInfo;
    return {
      backend: 'WebGPU' as const,
      gpu: info?.description?.trim() || [info?.vendor, info?.architecture].filter(Boolean).join(' '),
    };
  }
  const gl = backend.gl;
  const ext = gl?.getExtension('WEBGL_debug_renderer_info');
  const gpu = gl && ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? '') : '';
  return { backend: 'WebGL2' as const, gpu };
}
