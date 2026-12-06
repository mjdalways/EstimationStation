import * as THREE from 'three';

export function createContactShading(renderer) {
    if (!renderer.extensions.has('EXT_color_buffer_float')) return null;

    const target = new THREE.WebGLRenderTarget(1, 1, {
        type: THREE.HalfFloatType,
        depthTexture: new THREE.DepthTexture(1, 1)
    });
    const size = new THREE.Vector2();
    const material = new THREE.ShaderMaterial({
        uniforms: {
            sceneColor: { value: target.texture },
            sceneDepth: { value: target.depthTexture },
            inverseProjection: { value: new THREE.Matrix4() },
            texel: { value: new THREE.Vector2() }
        },
        depthTest: false,
        depthWrite: false,
        vertexShader: `
            varying vec2 screenUv;
            void main() {
                screenUv = uv;
                gl_Position = vec4(position.xy, 0.0, 1.0);
            }`,
        fragmentShader: `
            uniform sampler2D sceneColor;
            uniform sampler2D sceneDepth;
            uniform mat4 inverseProjection;
            uniform vec2 texel;
            varying vec2 screenUv;

            vec3 viewPosition(vec2 uv, float depth) {
                vec4 position = inverseProjection * vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
                return position.xyz / position.w;
            }

            void main() {
                vec4 color = texture2D(sceneColor, screenUv);
                float depth = texture2D(sceneDepth, screenUv).r;
                vec3 center = viewPosition(screenUv, depth);
                vec3 surface = cross(dFdx(center), dFdy(center));
                float facing = length(surface);
                if (depth < 0.99999 && facing > 0.00000001) {
                    vec3 normal = surface / facing;
                    vec2 radius = clamp(vec2(70.0 / max(1.0, -center.z)), 2.0, 18.0) * texel;
                    float shade = 0.0;
                    for (int i = 0; i < 8; ++i) {
                        float angle = float(i) * 0.78539816;
                        float ring = mod(float(i), 2.0) == 0.0 ? 1.0 : 0.65;
                        vec2 uv = clamp(screenUv + vec2(cos(angle), sin(angle)) * radius * ring, texel, 1.0 - texel);
                        float nearbyDepth = texture2D(sceneDepth, uv).r;
                        vec3 delta = viewPosition(uv, nearbyDepth) - center;
                        float distanceToSample = length(delta);
                        if (nearbyDepth < 0.99999 && distanceToSample > 0.002) {
                            float aboveSurface = dot(delta, normal);
                            shade += smoothstep(0.009, 0.045, aboveSurface)
                                * (1.0 - smoothstep(0.035, 0.30, distanceToSample));
                        }
                    }
                    color.rgb *= 1.0 - shade * 0.042;
                }
                gl_FragColor = color;
                #include <tonemapping_fragment>
                #include <colorspace_fragment>
            }`
    });
    const screen = new THREE.Scene();
    const camera = new THREE.Camera();
    const geometry = new THREE.PlaneGeometry(2, 2);
    const quad = new THREE.Mesh(geometry, material);
    quad.frustumCulled = false;
    screen.add(quad);

    return {
        render(scene, roomCamera) {
            renderer.getDrawingBufferSize(size);
            if (target.width !== size.x || target.height !== size.y) {
                target.setSize(size.x, size.y);
                material.uniforms.texel.value.set(1 / size.x, 1 / size.y);
            }
            material.uniforms.inverseProjection.value.copy(roomCamera.projectionMatrixInverse);
            renderer.setRenderTarget(target);
            try { renderer.render(scene, roomCamera); }
            finally { renderer.setRenderTarget(null); }
            renderer.render(screen, camera);
        },
        dispose() {
            target.dispose();
            material.dispose();
            geometry.dispose();
        }
    };
}
