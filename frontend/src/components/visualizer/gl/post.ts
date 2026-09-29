/**
 * Post-processing: bloom, filmic tone mapping, chromatic aberration, grain,
 * vignette.
 *
 * This is what separates "some shapes on a canvas" from something that looks
 * expensive. The scene draws raw additive energy into an offscreen target; the
 * chain here is what turns that into deep blacks with light that appears to
 * bleed, rather than flat pixels on black.
 *
 * Bloom is two or three separable blur iterations at quarter resolution — cheap
 * enough for a phone, wide enough to read as glow rather than a halo.
 */

import {
  createRenderTarget,
  deleteRenderTarget,
  drawFullscreen,
  FULLSCREEN_VS,
  GLProgram,
  GLSL_NOISE,
  resizeRenderTarget,
  type GLCapabilities,
  type RenderTarget,
} from './core'
import type { Palette, QualitySettings } from '../types'

const BRIGHT_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_src;
uniform float u_threshold;

void main() {
  vec3 c = texture(u_src, v_uv).rgb;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  // Soft knee: square the excess so the transition into bloom is gradual and
  // mid-tones do not suddenly start glowing.
  float excess = max(0.0, l - u_threshold);
  float weight = excess * excess / max(l * l + 1e-4, 1e-4);
  outColor = vec4(c * clamp(weight, 0.0, 4.0), 1.0);
}
`

const BLUR_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_src;
uniform vec2 u_direction;

const float W0 = 0.227027;
const float W1 = 0.1945946;
const float W2 = 0.1216216;
const float W3 = 0.054054;
const float W4 = 0.016216;

void main() {
  vec3 sum = texture(u_src, v_uv).rgb * W0;
  sum += texture(u_src, v_uv + u_direction * 1.0).rgb * W1;
  sum += texture(u_src, v_uv - u_direction * 1.0).rgb * W1;
  sum += texture(u_src, v_uv + u_direction * 2.0).rgb * W2;
  sum += texture(u_src, v_uv - u_direction * 2.0).rgb * W2;
  sum += texture(u_src, v_uv + u_direction * 3.0).rgb * W3;
  sum += texture(u_src, v_uv - u_direction * 3.0).rgb * W3;
  sum += texture(u_src, v_uv + u_direction * 4.0).rgb * W4;
  sum += texture(u_src, v_uv - u_direction * 4.0).rgb * W4;
  outColor = vec4(sum, 1.0);
}
`

const COMPOSITE_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_scene;
uniform sampler2D u_bloom;
uniform vec2 u_resolution;
uniform vec3 u_deep;
uniform float u_bloomStrength;
uniform float u_chromatic;
uniform float u_grain;
uniform float u_vignette;
uniform float u_time;
uniform float u_exposure;

${GLSL_NOISE}

// Narkowicz's ACES approximation. Keeps highlights from clipping to flat white
// as additive particles pile up, which is what makes the bright cores read as
// light rather than as blown-out paint.
vec3 aces(vec3 x) {
  const float a = 2.51;
  const float b = 0.03;
  const float c = 2.43;
  const float d = 0.59;
  const float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

void main() {
  vec2 centered = v_uv - 0.5;
  float r2 = dot(centered, centered);

  vec3 scene;
  if (u_chromatic > 0.0) {
    // Radial dispersion, strongest at the edges. Sub-pixel amounts only — the
    // moment it is visible as coloured fringing it looks like a bug.
    vec2 offset = centered * u_chromatic * (0.0025 + r2 * 0.012);
    scene.r = texture(u_scene, v_uv + offset).r;
    scene.g = texture(u_scene, v_uv).g;
    scene.b = texture(u_scene, v_uv - offset).b;
  } else {
    scene = texture(u_scene, v_uv).rgb;
  }

  vec3 bloom = texture(u_bloom, v_uv).rgb * u_bloomStrength;
  vec3 color = scene + bloom;

  color += u_deep * 0.55;
  color = aces(color * u_exposure);

  // Vignette in linear-ish space before grain so the grain stays even.
  color *= 1.0 - u_vignette * smoothstep(0.15, 0.72, r2);

  if (u_grain > 0.0) {
    float n = hash21(v_uv * u_resolution + fract(u_time) * 1371.0);
    // Signed, and scaled by luminance so shadows stay clean — grain crawling in
    // the black areas is the fastest way to make a dark UI look cheap.
    float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
    color += (n - 0.5) * u_grain * (0.25 + luma * 0.9);
  }

  outColor = vec4(max(color, vec3(0.0)), 1.0);
}
`

export class PostChain {
  private gl: WebGL2RenderingContext
  private caps: GLCapabilities
  private vao: WebGLVertexArrayObject
  private brightProgram: GLProgram
  private blurProgram: GLProgram
  private compositeProgram: GLProgram

  scene: RenderTarget
  private bright: RenderTarget
  private blurA: RenderTarget
  private blurB: RenderTarget

  private width = 1
  private height = 1

  constructor(gl: WebGL2RenderingContext, caps: GLCapabilities) {
    this.gl = gl
    this.caps = caps

    const vao = gl.createVertexArray()
    if (!vao) throw new Error('gl: could not create VAO')
    this.vao = vao

    this.brightProgram = new GLProgram(gl, FULLSCREEN_VS, BRIGHT_FS)
    this.blurProgram = new GLProgram(gl, FULLSCREEN_VS, BLUR_FS)
    this.compositeProgram = new GLProgram(gl, FULLSCREEN_VS, COMPOSITE_FS)

    this.scene = createRenderTarget(gl, caps, 1, 1)
    this.bright = createRenderTarget(gl, caps, 1, 1)
    this.blurA = createRenderTarget(gl, caps, 1, 1)
    this.blurB = createRenderTarget(gl, caps, 1, 1)
  }

  resize(width: number, height: number): void {
    this.width = Math.max(1, width)
    this.height = Math.max(1, height)
    const half = { w: Math.max(1, this.width >> 1), h: Math.max(1, this.height >> 1) }
    const quarter = { w: Math.max(1, this.width >> 2), h: Math.max(1, this.height >> 2) }

    resizeRenderTarget(this.gl, this.caps, this.scene, this.width, this.height)
    resizeRenderTarget(this.gl, this.caps, this.bright, half.w, half.h)
    resizeRenderTarget(this.gl, this.caps, this.blurA, quarter.w, quarter.h)
    resizeRenderTarget(this.gl, this.caps, this.blurB, quarter.w, quarter.h)
  }

  /** Bind the scene target and clear it. Call before the scene draws. */
  begin(palette: Palette): void {
    const gl = this.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.scene.framebuffer)
    gl.viewport(0, 0, this.scene.width, this.scene.height)
    gl.clearColor(palette.deep[0] * 0.5, palette.deep[1] * 0.5, palette.deep[2] * 0.5, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
  }

  /** Run the chain and present to the default framebuffer. */
  end(quality: QualitySettings, palette: Palette, time: number): void {
    const gl = this.gl
    gl.bindVertexArray(this.vao)
    gl.disable(gl.BLEND)
    gl.disable(gl.DEPTH_TEST)

    if (quality.bloom) {
      this.brightProgram.use()
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bright.framebuffer)
      gl.viewport(0, 0, this.bright.width, this.bright.height)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.scene.texture)
      gl.uniform1i(this.brightProgram.loc('u_src'), 0)
      gl.uniform1f(this.brightProgram.loc('u_threshold'), 0.42)
      drawFullscreen(gl)

      this.blurProgram.use()
      gl.uniform1i(this.blurProgram.loc('u_src'), 0)

      let source: RenderTarget = this.bright
      for (let i = 0; i < quality.bloomIterations; i += 1) {
        // Widen the kernel each iteration so a couple of passes still reach far
        // enough to look like glow rather than a tight halo.
        const spread = 1 + i * 1.35

        gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurA.framebuffer)
        gl.viewport(0, 0, this.blurA.width, this.blurA.height)
        gl.bindTexture(gl.TEXTURE_2D, source.texture)
        gl.uniform2f(this.blurProgram.loc('u_direction'), spread / this.blurA.width, 0)
        drawFullscreen(gl)

        gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurB.framebuffer)
        gl.viewport(0, 0, this.blurB.width, this.blurB.height)
        gl.bindTexture(gl.TEXTURE_2D, this.blurA.texture)
        gl.uniform2f(this.blurProgram.loc('u_direction'), 0, spread / this.blurB.height)
        drawFullscreen(gl)

        source = this.blurB
      }
    }

    this.compositeProgram.use()
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, this.width, this.height)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.scene.texture)
    gl.activeTexture(gl.TEXTURE1)
    // With bloom off, the scene texture stands in and strength is zero — one
    // less branch and no risk of sampling an uninitialised target.
    gl.bindTexture(gl.TEXTURE_2D, quality.bloom ? this.blurB.texture : this.scene.texture)

    const p = this.compositeProgram
    gl.uniform1i(p.loc('u_scene'), 0)
    gl.uniform1i(p.loc('u_bloom'), 1)
    gl.uniform2f(p.loc('u_resolution'), this.width, this.height)
    gl.uniform3f(p.loc('u_deep'), palette.deep[0], palette.deep[1], palette.deep[2])
    gl.uniform1f(p.loc('u_bloomStrength'), quality.bloom ? 0.85 : 0)
    gl.uniform1f(p.loc('u_chromatic'), quality.chromatic)
    gl.uniform1f(p.loc('u_grain'), quality.grain)
    gl.uniform1f(p.loc('u_vignette'), 0.55)
    gl.uniform1f(p.loc('u_time'), time)
    gl.uniform1f(p.loc('u_exposure'), 1.15)
    drawFullscreen(gl)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindVertexArray(null)
  }

  dispose(): void {
    const gl = this.gl
    this.brightProgram.dispose()
    this.blurProgram.dispose()
    this.compositeProgram.dispose()
    deleteRenderTarget(gl, this.scene)
    deleteRenderTarget(gl, this.bright)
    deleteRenderTarget(gl, this.blurA)
    deleteRenderTarget(gl, this.blurB)
    gl.deleteVertexArray(this.vao)
  }
}
