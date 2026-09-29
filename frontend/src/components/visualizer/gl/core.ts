/**
 * Minimal WebGL2 helpers: context creation, shader programs (including
 * transform-feedback linking), render targets and a fullscreen triangle.
 *
 * ## Why raw WebGL2 and not Three.js
 *
 * Three.js is the obvious reach, and it was rejected on bundle grounds. The app
 * ships a single ~382 KB chunk with no code splitting; three + its WebGPU
 * renderer would roughly double first load for a feature most sessions never
 * open. Everything the scenes here need — transform feedback for particle
 * physics, a couple of FBOs, a bloom chain — is a few hundred lines against the
 * raw API, and none of it benefits from a scene graph, a material system or a
 * loader stack. The renderer abstraction below keeps a WebGPU backend a drop-in
 * addition if Safari ever ships it.
 */

export interface GLCapabilities {
  /** Half-float render targets available — gives bloom real headroom. */
  floatTargets: boolean
  maxTextureSize: number
  /** Colour format used for offscreen targets. */
  colorInternalFormat: number
  colorType: number
}

export interface GLContext {
  gl: WebGL2RenderingContext
  caps: GLCapabilities
}

/**
 * WebGPU probe. Not a backend — see VISUALIZER.md for why the capability ladder
 * stops at WebGL2 today. Reported so the fallback path is observable.
 */
export function hasWebGPU(): boolean {
  return typeof navigator !== 'undefined' && 'gpu' in navigator
}

export function createGLContext(canvas: HTMLCanvasElement): GLContext | null {
  let gl: WebGL2RenderingContext | null = null
  try {
    gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      // The scenes composite their own trails and bloom; letting the browser
      // clear between frames would throw that away.
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
      desynchronized: true,
      premultipliedAlpha: true,
    })
  } catch {
    return null
  }
  if (!gl) return null

  const floatTargets =
    gl.getExtension('EXT_color_buffer_float') !== null ||
    gl.getExtension('EXT_color_buffer_half_float') !== null

  return {
    gl,
    caps: {
      floatTargets,
      maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
      colorInternalFormat: floatTargets ? gl.RGBA16F : gl.RGBA8,
      colorType: floatTargets ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
    },
  }
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new Error('gl: could not create shader')
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? 'unknown error'
    gl.deleteShader(shader)
    throw new Error(`gl: shader compile failed — ${log}`)
  }
  return shader
}

/** A linked program with cached uniform locations. */
export class GLProgram {
  readonly program: WebGLProgram
  private gl: WebGL2RenderingContext
  private locations = new Map<string, WebGLUniformLocation | null>()

  constructor(
    gl: WebGL2RenderingContext,
    vertexSource: string,
    fragmentSource: string,
    transformFeedbackVaryings?: readonly string[],
  ) {
    this.gl = gl
    const program = gl.createProgram()
    if (!program) throw new Error('gl: could not create program')

    const vs = compile(gl, gl.VERTEX_SHADER, vertexSource)
    const fs = compile(gl, gl.FRAGMENT_SHADER, fragmentSource)
    gl.attachShader(program, vs)
    gl.attachShader(program, fs)

    if (transformFeedbackVaryings && transformFeedbackVaryings.length > 0) {
      // Must be set before linking.
      gl.transformFeedbackVaryings(
        program,
        transformFeedbackVaryings as string[],
        gl.INTERLEAVED_ATTRIBS,
      )
    }

    gl.linkProgram(program)
    gl.deleteShader(vs)
    gl.deleteShader(fs)

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) ?? 'unknown error'
      gl.deleteProgram(program)
      throw new Error(`gl: program link failed — ${log}`)
    }

    this.program = program
  }

  use(): void {
    this.gl.useProgram(this.program)
  }

  /** Cached uniform location. Returns null for uniforms optimised away. */
  loc(name: string): WebGLUniformLocation | null {
    const cached = this.locations.get(name)
    if (cached !== undefined) return cached
    const location = this.gl.getUniformLocation(this.program, name)
    this.locations.set(name, location)
    return location
  }

  attrib(name: string): number {
    return this.gl.getAttribLocation(this.program, name)
  }

  dispose(): void {
    this.gl.deleteProgram(this.program)
    this.locations.clear()
  }
}

export interface RenderTarget {
  framebuffer: WebGLFramebuffer
  texture: WebGLTexture
  width: number
  height: number
}

export function createRenderTarget(
  gl: WebGL2RenderingContext,
  caps: GLCapabilities,
  width: number,
  height: number,
): RenderTarget {
  const texture = gl.createTexture()
  const framebuffer = gl.createFramebuffer()
  if (!texture || !framebuffer) throw new Error('gl: could not create render target')

  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    caps.colorInternalFormat,
    Math.max(1, width),
    Math.max(1, height),
    0,
    gl.RGBA,
    caps.colorType,
    null,
  )
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.bindTexture(gl.TEXTURE_2D, null)

  return { framebuffer, texture, width, height }
}

export function resizeRenderTarget(
  gl: WebGL2RenderingContext,
  caps: GLCapabilities,
  target: RenderTarget,
  width: number,
  height: number,
): void {
  const w = Math.max(1, width)
  const h = Math.max(1, height)
  if (target.width === w && target.height === h) return
  target.width = w
  target.height = h
  gl.bindTexture(gl.TEXTURE_2D, target.texture)
  gl.texImage2D(gl.TEXTURE_2D, 0, caps.colorInternalFormat, w, h, 0, gl.RGBA, caps.colorType, null)
  gl.bindTexture(gl.TEXTURE_2D, null)
}

export function deleteRenderTarget(gl: WebGL2RenderingContext, target: RenderTarget): void {
  gl.deleteFramebuffer(target.framebuffer)
  gl.deleteTexture(target.texture)
}

/**
 * Vertex shader for any fullscreen pass. Uses gl_VertexID to synthesise an
 * oversized triangle, so no vertex buffer is needed at all — one less thing to
 * allocate, bind and leak.
 */
export const FULLSCREEN_VS = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`

/** Draw the fullscreen triangle. A VAO must already be bound. */
export function drawFullscreen(gl: WebGL2RenderingContext): void {
  gl.drawArrays(gl.TRIANGLES, 0, 3)
}

/** Shared GLSL: hash and value noise used by more than one scene. */
export const GLSL_NOISE = `
float hash11(float n) { return fract(sin(n) * 43758.5453123); }

vec2 hash22(vec2 p) {
  vec3 a = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  a += dot(a, a.yzx + 33.33);
  return fract((a.xx + a.yz) * a.zy);
}

float hash21(vec2 p) {
  vec3 a = fract(vec3(p.xyx) * 0.1031);
  a += dot(a, a.yzx + 33.33);
  return fract((a.x + a.y) * a.z);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float fbm(vec2 p) {
  float total = 0.0;
  float amplitude = 0.5;
  for (int i = 0; i < 4; i++) {
    total += vnoise(p) * amplitude;
    p = p * 2.03 + vec2(17.3, 9.1);
    amplitude *= 0.5;
  }
  return total;
}
`
