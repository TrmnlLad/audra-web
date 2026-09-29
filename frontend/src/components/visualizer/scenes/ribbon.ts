/**
 * Ribbon — a liquid plasma waveform.
 *
 * The line is the conditioned time-domain waveform (see `lib/audio/waveform.ts`),
 * not the spectrum: EMA-smoothed, Savitzky-Golay filtered, spring-driven and
 * Catmull-Rom subdivided before it ever reaches the GPU. The FFT is still used,
 * but only to drive *appearance* — thickness, glow, colour, turbulence — which
 * is the division of labour that makes this style read as fluid rather than as
 * a chart.
 *
 * The whole conditioned line is uploaded to a 1-D float texture each frame.
 * Both passes then read from it:
 *
 *  - a triangle strip that extrudes the line along its normal into a ribbon,
 *  - particles that spring onto the line, inherit its tangent as flow and its
 *    vertical velocity as motion, and drift along it.
 *
 * Particles are bound to a *parametric* position rather than searching for the
 * nearest point on the curve. Nearest-point search is O(line length) per
 * particle; parameterising is O(1) and additionally lets particles flow along
 * the ribbon, which is the effect we actually want.
 *
 * Trails come from a persistent feedback buffer rather than geometry, so the
 * glow costs one fullscreen blend regardless of particle count.
 */

import { approach, clamp, clamp01 } from '@/lib/audio/dsp'
import type { AudioFrame } from '@/lib/audio/types'
import {
  createRenderTarget,
  deleteRenderTarget,
  drawFullscreen,
  FULLSCREEN_VS,
  GLProgram,
  GLSL_NOISE,
  resizeRenderTarget,
  type RenderTarget,
} from '../gl/core'
import { ParticleSystem, POINT_SPRITE_FS } from '../gl/particles'
import type { Palette, Scene, SceneContext, SceneFactory } from '../types'

/** Shared GLSL for reading a point off the spline texture. */
const SPLINE_GLSL = `
uniform sampler2D u_spline;   // (amplitude, slope, velocity, curvature)
uniform float u_count;
uniform float u_amp;
uniform float u_halfWidth;

struct SplinePoint {
  vec2 position;
  vec2 tangent;
  vec2 normal;
  float velocity;
  float curvature;
};

SplinePoint sampleSpline(float s) {
  vec4 d = texture(u_spline, vec2(clamp(s, 0.0, 1.0), 0.5));

  SplinePoint p;
  p.position = vec2((s * 2.0 - 1.0) * u_halfWidth, d.x * u_amp);

  // dx between adjacent samples in clip space; the slope is per-sample, so the
  // tangent is just (dx, slope * amp) normalised.
  float dx = (2.0 * u_halfWidth) / u_count;
  p.tangent = normalize(vec2(dx, d.y * u_amp));
  p.normal = vec2(-p.tangent.y, p.tangent.x);
  p.velocity = d.z;
  p.curvature = d.w;
  return p;
}
`

const RIBBON_VS = `#version 300 es
precision highp float;

out float v_side;
out float v_curve;
out float v_s;

${SPLINE_GLSL}

uniform float u_thickness;
uniform float u_aspect;

void main() {
  int index = gl_VertexID / 2;
  float side = (gl_VertexID % 2 == 0) ? -1.0 : 1.0;
  float s = float(index) / (u_count - 1.0);

  SplinePoint p = sampleSpline(s);

  // Thicken where the line kinks — a sharp transient reads as a bulge in the
  // ribbon rather than only as a spike in height.
  float thickness = u_thickness * (1.0 + p.curvature * 1.8);
  vec2 offset = p.normal * side * thickness;
  // Undo the aspect stretch on the horizontal component so the ribbon has even
  // thickness rather than being squashed on a wide viewport.
  offset.x /= u_aspect;

  gl_Position = vec4(p.position + offset, 0.0, 1.0);
  v_side = side;
  v_curve = p.curvature;
  v_s = s;
}
`

const RIBBON_FS = `#version 300 es
precision highp float;

in float v_side;
in float v_curve;
in float v_s;
out vec4 outColor;

uniform vec3 u_primary;
uniform vec3 u_secondary;
uniform vec3 u_accent;
uniform float u_energy;
uniform float u_glow;

void main() {
  // Soft edges across the ribbon's width.
  float across = 1.0 - abs(v_side);
  float core = smoothstep(0.0, 0.55, across);

  vec3 base = mix(u_secondary, u_primary, v_s);
  vec3 color = mix(base, u_accent, clamp(v_curve * 1.6, 0.0, 1.0));

  // Fade both ends so the ribbon does not terminate in a hard edge at the
  // viewport boundary.
  float ends = smoothstep(0.0, 0.06, v_s) * smoothstep(1.0, 0.94, v_s);

  float alpha = (0.10 + core * 0.55) * ends * (0.45 + u_energy * 0.9) * u_glow;
  outColor = vec4(color * alpha, alpha);
}
`

const UPDATE_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec2 a_vel;
layout(location = 2) in float a_s;
layout(location = 3) in float a_seed;

out vec2 v_pos;
out vec2 v_vel;
out float v_s;
out float v_seed;

${GLSL_NOISE}
${SPLINE_GLSL}

uniform float u_dt;
uniform float u_time;
uniform float u_stiffness;
uniform float u_damping;
uniform float u_flow;
uniform float u_inherit;
uniform float u_spread;
uniform float u_turbulence;
uniform float u_burst;

void main() {
  // Drift along the line. Per-particle rate so the flow shears rather than
  // moving as one rigid block.
  float rate = 0.35 + fract(a_seed * 0.731) * 0.9;
  float s = fract(a_s + u_dt * u_flow * rate);

  SplinePoint p = sampleSpline(s);

  // Lateral offset, widened by curvature so particles fan out at the kinks.
  float lateral = (fract(a_seed * 1.37) * 2.0 - 1.0) * u_spread * (0.35 + p.curvature * 2.2);
  vec2 target = p.position + p.normal * lateral;

  vec2 pos = a_pos;
  vec2 vel = a_vel;

  // Spring onto the line. Stiffness and damping are per fixed step, which is
  // why the caller runs this on a fixed accumulator.
  vel += (target - pos) * u_stiffness;
  // Inherit the ribbon's own motion: tangent as flow, vertical velocity as the
  // kick that makes particles appear to be carried by the wave rather than
  // merely stuck to it.
  vel += p.tangent * u_flow * 0.35;
  vel += p.normal * p.velocity * u_inherit;
  // Transients throw particles off along the normal.
  vel += p.normal * sign(lateral) * p.curvature * u_burst;

  vec2 drift = hash22(vec2(a_seed * 91.7, u_time * 0.6)) - 0.5;
  vel += drift * u_turbulence;

  vel *= u_damping;
  pos += vel;

  v_pos = pos;
  v_vel = vel;
  v_s = s;
  v_seed = a_seed;
}
`

const RENDER_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec2 a_vel;
layout(location = 2) in float a_s;
layout(location = 3) in float a_seed;

out vec3 v_color;
out float v_alpha;

uniform vec3 u_primary;
uniform vec3 u_secondary;
uniform vec3 u_accent;
uniform float u_size;
uniform float u_energy;
uniform float u_gain;
uniform float u_flash;

void main() {
  gl_Position = vec4(a_pos, 0.0, 1.0);

  // Bounded speed measure — never saturates, so brightness keeps its dynamic
  // range between a quiet intro and a drop.
  float mag = length(a_vel);
  float speed = mag / (mag + 0.06);

  gl_PointSize = u_size * (0.55 + speed * 2.6);

  vec3 cool = mix(u_secondary, u_primary, a_s);
  v_color = mix(cool, u_accent, speed) * (0.5 + u_energy * 1.0) * u_flash;
  v_alpha = (speed * speed * 0.5 + 0.002) * u_gain;
}
`

const FADE_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform float u_fade;
void main() { outColor = vec4(vec3(u_fade), 1.0); }
`

const BLIT_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_src;
void main() { outColor = vec4(texture(u_src, v_uv).rgb, 1.0); }
`

const FIXED_STEP = 1 / 120
const MAX_STEPS = 3

class RibbonScene implements Scene {
  readonly id = 'ribbon'

  private gl: WebGL2RenderingContext
  private context: SceneContext
  private particles: ParticleSystem
  private ribbonProgram: GLProgram
  private fadeProgram: GLProgram
  private blitProgram: GLProgram
  private trail: RenderTarget
  private vao: WebGLVertexArrayObject
  private splineTexture: WebGLTexture
  private splineData: Float32Array
  private splineCount = 0

  private accumulator = 0
  private time = 0
  private width: number
  private height: number
  private amp = 0.3

  constructor(context: SceneContext) {
    this.context = context
    this.gl = context.gl
    this.width = context.width
    this.height = context.height

    const gl = this.gl
    const vao = gl.createVertexArray()
    const splineTexture = gl.createTexture()
    if (!vao || !splineTexture) throw new Error('gl: could not allocate ribbon resources')
    this.vao = vao
    this.splineTexture = splineTexture

    this.ribbonProgram = new GLProgram(gl, RIBBON_VS, RIBBON_FS)
    this.fadeProgram = new GLProgram(gl, FULLSCREEN_VS, FADE_FS)
    this.blitProgram = new GLProgram(gl, FULLSCREEN_VS, BLIT_FS)
    this.trail = createRenderTarget(gl, this.capsOf(context), this.width, this.height)
    this.splineData = new Float32Array(0)

    const count = Math.max(
      6000,
      Math.round(120000 * context.quality.density * (context.surface === 'panel' ? 0.3 : 1)),
    )

    this.particles = new ParticleSystem(gl, {
      count,
      attributes: [{ size: 2 }, { size: 2 }, { size: 1 }, { size: 1 }],
      varyings: ['v_pos', 'v_vel', 'v_s', 'v_seed'],
      updateVertexShader: UPDATE_VS,
      renderVertexShader: RENDER_VS,
      renderFragmentShader: POINT_SPRITE_FS,
      seed: (data, offset, index, total) => {
        const s = index / total
        data[offset] = s * 2 - 1
        data[offset + 1] = 0
        data[offset + 2] = 0
        data[offset + 3] = 0
        data[offset + 4] = s
        data[offset + 5] = s * 613.7 + 0.211
      },
    })
  }

  private capsOf(context: SceneContext) {
    const gl = context.gl
    const float =
      gl.getExtension('EXT_color_buffer_float') !== null ||
      gl.getExtension('EXT_color_buffer_half_float') !== null
    return {
      floatTargets: float,
      maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
      colorInternalFormat: float ? gl.RGBA16F : gl.RGBA8,
      colorType: float ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
    }
  }

  private ensureSplineTexture(count: number): void {
    if (count === this.splineCount) return
    const gl = this.gl
    this.splineCount = count
    this.splineData = new Float32Array(count * 4)

    gl.bindTexture(gl.TEXTURE_2D, this.splineTexture)
    // RGBA16F is filterable in core WebGL2 (unlike RGBA32F), so the linear
    // sampling that smooths between spline samples costs no extension.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, count, 1, 0, gl.RGBA, gl.FLOAT, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.bindTexture(gl.TEXTURE_2D, null)
  }

  resize(width: number, height: number): void {
    this.width = width
    this.height = height
    resizeRenderTarget(this.gl, this.capsOf(this.context), this.trail, width, height)
  }

  setQuality(quality: SceneContext['quality']): void {
    this.context = { ...this.context, quality }
  }

  update(frame: AudioFrame, palette: Palette): void {
    const gl = this.gl
    const { reducedMotion } = this.context
    const calm = reducedMotion ? 0.4 : 1
    const output = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null

    this.time += frame.dt

    // --- Upload the conditioned line --------------------------------------
    const wave = frame.wave
    this.ensureSplineTexture(wave.count)
    const data = this.splineData
    for (let i = 0; i < wave.count; i += 1) {
      const o = i * 4
      data[o] = wave.points[i]
      data[o + 1] = wave.slope[i]
      data[o + 2] = wave.velocity[i]
      data[o + 3] = wave.curvature[i]
    }
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.splineTexture)
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, wave.count, 1, gl.RGBA, gl.FLOAT, data)

    // Bass physically stretches the line, exactly as the reference pipeline
    // prescribes — every kick makes the whole ribbon taller.
    const bass = clamp01(frame.groups.bass * 0.8 + frame.groups.sub * 0.5)
    this.amp = approach(this.amp, (0.26 + bass * 0.42 + frame.impact * 0.2) * calm, frame.dt, 0.07)

    const aspect = this.width / Math.max(1, this.height)
    const halfWidth = 1.05

    // --- Simulate ----------------------------------------------------------
    this.accumulator += frame.dt
    if (this.accumulator > FIXED_STEP * MAX_STEPS) this.accumulator = FIXED_STEP * MAX_STEPS

    const update = this.particles.updateProgram
    update.use()
    gl.uniform1i(update.loc('u_spline'), 0)
    gl.uniform1f(update.loc('u_count'), wave.count)
    gl.uniform1f(update.loc('u_amp'), this.amp)
    gl.uniform1f(update.loc('u_halfWidth'), halfWidth)
    gl.uniform1f(update.loc('u_dt'), FIXED_STEP)
    gl.uniform1f(update.loc('u_stiffness'), 0.15)
    gl.uniform1f(update.loc('u_damping'), 0.82)
    gl.uniform1f(update.loc('u_flow'), (0.09 + frame.energy * 0.16) * calm)
    gl.uniform1f(update.loc('u_inherit'), 0.0042 * calm)
    gl.uniform1f(update.loc('u_spread'), (0.014 + frame.groups.air * 0.035) * calm)
    gl.uniform1f(update.loc('u_turbulence'), (0.0006 + frame.hat * 0.004) * calm)
    gl.uniform1f(update.loc('u_burst'), (frame.kick * 0.03 + frame.impact * 0.02) * calm)

    while (this.accumulator >= FIXED_STEP) {
      this.accumulator -= FIXED_STEP
      gl.uniform1f(update.loc('u_time'), this.time)
      this.particles.step()
    }

    // --- Trail buffer ------------------------------------------------------
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.trail.framebuffer)
    gl.viewport(0, 0, this.trail.width, this.trail.height)
    gl.bindVertexArray(this.vao)

    const trailTau = reducedMotion ? 0.09 : 0.15
    this.fadeProgram.use()
    gl.uniform1f(this.fadeProgram.loc('u_fade'), Math.exp(-frame.dt / trailTau))
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ZERO, gl.SRC_COLOR)
    drawFullscreen(gl)

    // --- Ribbon ------------------------------------------------------------
    const ribbon = this.ribbonProgram
    ribbon.use()
    gl.uniform1i(ribbon.loc('u_spline'), 0)
    gl.uniform1f(ribbon.loc('u_count'), wave.count)
    gl.uniform1f(ribbon.loc('u_amp'), this.amp)
    gl.uniform1f(ribbon.loc('u_halfWidth'), halfWidth)
    gl.uniform1f(ribbon.loc('u_aspect'), aspect)
    // Thickness = base + treble + bass, per the reference recipe.
    gl.uniform1f(
      ribbon.loc('u_thickness'),
      (0.004 + frame.groups.air * 0.004 + bass * 0.014) * calm,
    )
    gl.uniform3fv(ribbon.loc('u_primary'), palette.primary as unknown as Float32List)
    gl.uniform3fv(ribbon.loc('u_secondary'), palette.secondary as unknown as Float32List)
    gl.uniform3fv(ribbon.loc('u_accent'), palette.accent as unknown as Float32List)
    gl.uniform1f(ribbon.loc('u_energy'), clamp01(frame.energy + frame.kick * 0.4))
    gl.uniform1f(ribbon.loc('u_glow'), 1 + frame.kick * 0.8 + frame.impact * 0.6)

    gl.blendFunc(gl.SRC_ALPHA, gl.ONE)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, wave.count * 2)
    gl.bindVertexArray(null)

    // --- Particles ---------------------------------------------------------
    const render = this.particles.renderProgram
    render.use()
    gl.uniform3fv(render.loc('u_primary'), palette.primary as unknown as Float32List)
    gl.uniform3fv(render.loc('u_secondary'), palette.secondary as unknown as Float32List)
    gl.uniform3fv(render.loc('u_accent'), palette.accent as unknown as Float32List)
    gl.uniform1f(render.loc('u_size'), clamp(Math.min(this.width, this.height) / 620, 1, 3))
    gl.uniform1f(render.loc('u_energy'), clamp01(frame.energy + frame.kick * 0.35))
    gl.uniform1f(render.loc('u_gain'), clamp(90000 / this.particles.count, 0.3, 3))
    gl.uniform1f(render.loc('u_flash'), 1 + frame.kick * 0.8 + frame.chop * 0.5)
    this.particles.draw()

    // --- Present -----------------------------------------------------------
    gl.bindFramebuffer(gl.FRAMEBUFFER, output)
    gl.viewport(0, 0, this.width, this.height)
    this.blitProgram.use()
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.trail.texture)
    gl.uniform1i(this.blitProgram.loc('u_src'), 0)
    gl.blendFunc(gl.ONE, gl.ONE)
    gl.bindVertexArray(this.vao)
    drawFullscreen(gl)
    gl.bindVertexArray(null)
    gl.disable(gl.BLEND)
  }

  dispose(): void {
    const gl = this.gl
    this.particles.dispose()
    this.ribbonProgram.dispose()
    this.fadeProgram.dispose()
    this.blitProgram.dispose()
    deleteRenderTarget(gl, this.trail)
    gl.deleteVertexArray(this.vao)
    gl.deleteTexture(this.splineTexture)
  }
}

export const createRibbonScene: SceneFactory = (context) => new RibbonScene(context)
