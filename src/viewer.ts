// The 3D viewer. three.js is a separate chunk that loads the first time someone opens it.

export interface Shown { stl: ArrayBuffer; colour: number; shift?: number }

export interface Viewer { close(): void }

export async function view(stage: HTMLElement, parts: Shown[], alive: () => boolean): Promise<Viewer | null> {
  const THREE = await import("three");
  const { STLLoader } = await import("three/addons/loaders/STLLoader.js");
  const { OrbitControls } = await import("three/addons/controls/OrbitControls.js");
  if (!alive()) return null;

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(devicePixelRatio);
  stage.prepend(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xf4efe7);
  const cam = new THREE.PerspectiveCamera(35, 1, 0.1, 5000);
  scene.add(new THREE.HemisphereLight(0xffffff, 0xb9a48f, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(80, -120, 200);
  scene.add(sun);

  const loader = new STLLoader(), group = new THREE.Group();
  for (const p of parts) {
    const geometry = loader.parse(p.stl);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: p.colour, roughness: 0.55, metalness: 0, flatShading: true }));
    mesh.position.x = p.shift ?? 0;
    group.add(mesh);
  }
  scene.add(group);
  const box = new THREE.Box3().setFromObject(group), size = box.getSize(new THREE.Vector3()).length();
  group.position.sub(box.getCenter(new THREE.Vector3()));
  cam.up.set(0, 0, 1);
  cam.position.set(size * 0.35, -size * 0.95, size * 0.85);
  const ctl = new OrbitControls(cam, renderer.domElement);
  ctl.enableDamping = true;

  const fit = (): void => {
    const { width, height } = stage.getBoundingClientRect();
    renderer.setSize(width, height);
    cam.aspect = width / Math.max(1, height);
    cam.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(fit);
  ro.observe(stage);
  fit();
  let raf = 0;
  const tick = (): void => { ctl.update(); renderer.render(scene, cam); raf = requestAnimationFrame(tick); };
  tick();

  return {
    close() {
      cancelAnimationFrame(raf);
      ro.disconnect();
      ctl.dispose();
      group.traverse((o) => {
        const m = o as import("three").Mesh;
        if (m.geometry) { m.geometry.dispose(); (m.material as import("three").Material).dispose(); }
      });
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}

/** One still picture of the parts, seen from the same angle the viewer opens at. Null where WebGL isn't there. */
export async function snapshot(parts: Shown[], width: number, height: number, background = 0xffffff): Promise<HTMLCanvasElement | null> {
  try {
    const THREE = await import("three");
    const { STLLoader } = await import("three/addons/loaders/STLLoader.js");
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    try {
      renderer.setPixelRatio(1);
      renderer.setSize(width, height, false);
      const scene = new THREE.Scene();
      scene.background = new THREE.Color(background);
      scene.add(new THREE.HemisphereLight(0xffffff, 0xb9a48f, 1.6));
      const sun = new THREE.DirectionalLight(0xffffff, 1.6);
      sun.position.set(80, -120, 200);
      scene.add(sun);
      const loader = new STLLoader(), group = new THREE.Group();
      for (const p of parts) {
        const geometry = loader.parse(p.stl);
        const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: p.colour, roughness: 0.55, metalness: 0, flatShading: true }));
        mesh.position.x = p.shift ?? 0;
        group.add(mesh);
      }
      scene.add(group);
      const box = new THREE.Box3().setFromObject(group), size = box.getSize(new THREE.Vector3()).length();
      group.position.sub(box.getCenter(new THREE.Vector3()));
      const cam = new THREE.PerspectiveCamera(30, width / height, 0.1, 5000);
      cam.up.set(0, 0, 1);
      cam.position.set(size * 0.45, -size * 1.15, size * 1.25);
      cam.lookAt(0, 0, 0);
      renderer.render(scene, cam);
      const out = document.createElement("canvas");
      out.width = width; out.height = height;
      out.getContext("2d")!.drawImage(renderer.domElement, 0, 0);
      group.traverse((o) => {
        const m = o as import("three").Mesh;
        if (m.geometry) { m.geometry.dispose(); (m.material as import("three").Material).dispose(); }
      });
      return out;
    } finally {
      renderer.dispose();
      renderer.forceContextLoss();
    }
  } catch {
    return null;
  }
}
