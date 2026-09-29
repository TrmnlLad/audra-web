/**
 * GPU particle system built on WebGL2 transform feedback.
 *
 * Transform feedback rather than ping-pong float textures, deliberately: it is
 * core WebGL2 with no extensions, so it works identically on iOS Safari, where
 * `EXT_color_buffer_float` is not guaranteed and half-float positions in a
 * [-1,1] domain quantise badly enough to show as visible particle jitter.
 * State lives in interleaved vertex buffers and never leaves the GPU.
 *
 * Attribute locations are fixed with `layout(location = N)` in both the update
 * and render shaders so a single VAO per buffer serves both programs.
 */

import { GLProgram } from './core'

export interface ParticleAttribute {
  /** Component count. Location is the index in the array. */
  size: number
}

export interface ParticleSystemOptions {
  count: number
  attributes: readonly ParticleAttribute[]
  /** Transform-feedback varying names, in the same order as `attributes`. */
  varyings: readonly string[]
  updateVertexShader: string
  renderVertexShader: string
  renderFragmentShader: string
  /** Fill one particle's slice of the interleaved buffer. */
  seed: (data: Float32Array, offset: number, index: number, count: number) => void
}

export class ParticleSystem {
  readonly count: number
  readonly updateProgram: GLProgram
  readonly renderProgram: GLProgram

  private gl: WebGL2RenderingContext
  private buffers: [WebGLBuffer, WebGLBuffer]
  private vaos: [WebGLVertexArrayObject, WebGLVertexArrayObject]
  private feedback: WebGLTransformFeedback
  private source = 0
  private stride: number

  constructor(gl: WebGL2RenderingContext, options: ParticleSystemOptions) {
    this.gl = gl
    this.count = options.count

    const floatsPerParticle = options.attributes.reduce((sum, a) => sum + a.size, 0)
    this.stride = floatsPerParticle

    // The update shader is vertex-only — rasterisation is discarded — but a
    // fragment shader is still required for the program to link.
    const nullFragment = `#version 300 es
precision mediump float;
out vec4 outColor;
void main() { outColor = vec4(0.0); }
`

    this.updateProgram = new GLProgram(
      gl,
      options.updateVertexShader,
      nullFragment,
      options.varyings,
    )
    this.renderProgram = new GLProgram(
      gl,
      options.renderVertexShader,
      options.renderFragmentShader,
    )

    const initial = new Float32Array(this.count * floatsPerParticle)
    for (let i = 0; i < this.count; i += 1) {
      options.seed(initial, i * floatsPerParticle, i, this.count)
    }

    const bufferA = gl.createBuffer()
    const bufferB = gl.createBuffer()
    const feedback = gl.createTransformFeedback()
    if (!bufferA || !bufferB || !feedback) {
      throw new Error('gl: could not allocate particle buffers')
    }
    this.buffers = [bufferA, bufferB]
    this.feedback = feedback

    for (const buffer of this.buffers) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      gl.bufferData(gl.ARRAY_BUFFER, initial, gl.DYNAMIC_COPY)
    }

    const byteStride = floatsPerParticle * 4
    const makeVao = (buffer: WebGLBuffer): WebGLVertexArrayObject => {
      const vao = gl.createVertexArray()
      if (!vao) throw new Error('gl: could not create particle VAO')
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      let offset = 0
      options.attributes.forEach((attribute, location) => {
        gl.enableVertexAttribArray(location)
        gl.vertexAttribPointer(location, attribute.size, gl.FLOAT, false, byteStride, offset * 4)
        offset += attribute.size
      })
      gl.bindVertexArray(null)
      return vao
    }

    this.vaos = [makeVao(bufferA), makeVao(bufferB)]
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
  }

  /**
   * Advance the simulation one step. Call `updateProgram.use()` and set uniforms
   * first — this only issues the transform-feedback draw and swaps buffers.
   */
  step(): void {
    const gl = this.gl
    const destination = 1 - this.source

    gl.enable(gl.RASTERIZER_DISCARD)
    gl.bindVertexArray(this.vaos[this.source])
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, this.feedback)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, this.buffers[destination])

    gl.beginTransformFeedback(gl.POINTS)
    gl.drawArrays(gl.POINTS, 0, this.count)
    gl.endTransformFeedback()

    // Unbind before the buffer is used as an attribute source again; some
    // drivers will happily render garbage otherwise.
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null)
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null)
    gl.disable(gl.RASTERIZER_DISCARD)
    gl.bindVertexArray(null)

    this.source = destination
  }

  /** Draw the current state as points. Set render uniforms first. */
  draw(): void {
    const gl = this.gl
    gl.bindVertexArray(this.vaos[this.source])
    gl.drawArrays(gl.POINTS, 0, this.count)
    gl.bindVertexArray(null)
  }

  /** Floats per particle — useful for sizing external staging buffers. */
  get floatsPerParticle(): number {
    return this.stride
  }

  dispose(): void {
    const gl = this.gl
    this.updateProgram.dispose()
    this.renderProgram.dispose()
    gl.deleteBuffer(this.buffers[0])
    gl.deleteBuffer(this.buffers[1])
    gl.deleteVertexArray(this.vaos[0])
    gl.deleteVertexArray(this.vaos[1])
    gl.deleteTransformFeedback(this.feedback)
  }
}

/** Soft round additive point sprite — shared by the particle scenes. */
export const POINT_SPRITE_FS = `#version 300 es
precision highp float;
in vec3 v_color;
in float v_alpha;
out vec4 outColor;

void main() {
  vec2 d = gl_PointCoord - 0.5;
  float r2 = dot(d, d) * 4.0;
  if (r2 > 1.0) discard;
  // Gaussian-ish core with a soft skirt: a hard disc reads as a sprite, this
  // reads as light.
  float a = exp(-r2 * 3.2) * v_alpha;
  outColor = vec4(v_color * a, a);
}
`
