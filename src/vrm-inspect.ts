export interface ExprMeta {
  active: Set<string>
  dispByName: Map<string, number>
  sigByName: Map<string, string>
}

/**
 * Inspect a VRM 0.x / 1.0 GLB buffer directly to identify expressions that
 * actually displace mesh vertices (including glTF sparse morph accessors) or
 * bind material changes, filtering out empty no-op presets.
 */
export function inspectVrmBuffer(buf: ArrayBuffer): ExprMeta | null {
  try {
    const dv = new DataView(buf)
    if (dv.getUint32(0, true) !== 0x46546c67) return null
    const jsonLen = dv.getUint32(12, true)
    const gltf = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, jsonLen)))
    const binStart = 20 + jsonLen + 8
    const meshes = gltf.meshes || []
    const accessors = gltf.accessors || []
    const bvs = gltf.bufferViews || []

    const targetDispCache = new Map<string, number>()
    const targetMaxDisp = (meshIdx: number, targetIdx: number) => {
      const key = `${meshIdx}:${targetIdx}`
      const cached = targetDispCache.get(key)
      if (cached !== undefined) return cached
      let maxD = 0
      const mesh = meshes[meshIdx]
      if (mesh) {
        for (const prim of mesh.primitives || []) {
          const posAccIdx = prim.targets?.[targetIdx]?.POSITION
          if (posAccIdx === undefined) continue
          const acc = accessors[posAccIdx]
          if (!acc) continue
          let bv = bvs[acc.bufferView], off = 0, cnt = 0
          if (acc.sparse?.values) {
            bv = bvs[acc.sparse.values.bufferView]
            if (!bv) continue
            off = binStart + (bv.byteOffset || 0) + (acc.sparse.values.byteOffset || 0)
            cnt = acc.sparse.count || 0
          } else {
            if (!bv) continue
            off = binStart + (bv.byteOffset || 0) + (acc.byteOffset || 0)
            cnt = acc.count || 0
          }
          const step = cnt > 4000 ? Math.ceil(cnt / 4000) : 1
          for (let i = 0; i < cnt; i += step) {
            const p = off + i * 12
            if (p + 12 > buf.byteLength) break
            const x = dv.getFloat32(p, true), y = dv.getFloat32(p + 4, true), z = dv.getFloat32(p + 8, true)
            const d = Math.hypot(x, y, z)
            if (d > maxD) maxD = d
          }
        }
      }
      targetDispCache.set(key, maxD)
      return maxD
    }

    const ext = gltf.extensions || {}
    const active = new Set<string>()
    const dispByName = new Map<string, number>()
    const sigByName = new Map<string, string>()

    const record = (keys: (string | undefined)[], disp: number, sig: string) => {
      for (const k of keys) {
        if (!k) continue
        active.add(k)
        dispByName.set(k, Math.max(dispByName.get(k) || 0, disp))
        if (sig && !sigByName.has(k)) sigByName.set(k, sig)
      }
    }

    if (ext.VRM?.blendShapeMaster?.blendShapeGroups) {
      const map0: Record<string, string> = {
        joy: 'happy', angry: 'angry', sorrow: 'sad', fun: 'relaxed',
        blink: 'blink', blink_l: 'blinkLeft', blink_r: 'blinkRight',
      }
      for (const g of ext.VRM.blendShapeMaster.blendShapeGroups) {
        const binds = g.binds || []
        const hasMat = (g.materialValues?.length || 0) > 0
        if (!binds.length && !hasMat) continue
        let md = hasMat ? 0.01 : 0
        for (const b of binds) md = Math.max(md, targetMaxDisp(b.mesh, b.index) * ((b.weight ?? 100) / 100))
        if (md <= 0.0005 && !hasMat) continue
        const sig = binds.map((b: { mesh: number; index: number }) => `${b.mesh}:${b.index}`).sort().join(',')
        record([g.name, g.name?.toLowerCase(), g.presetName && map0[g.presetName]], md, sig)
      }
      if (active.has('happy')) record(['smile'], dispByName.get('happy') || 0.01, sigByName.get('happy') || '')
      return { active, dispByName, sigByName }
    }

    if (ext.VRMC_vrm?.expressions) {
      for (const group of [ext.VRMC_vrm.expressions.preset || {}, ext.VRMC_vrm.expressions.custom || {}]) {
        for (const [k, v] of Object.entries(group) as [string, {
          morphTargetBinds?: { node: number; index: number; weight?: number }[]
          materialColorBinds?: unknown[]
          textureTransformBinds?: unknown[]
        }][]) {
          const binds = v?.morphTargetBinds || []
          const hasMat = (v?.materialColorBinds?.length || 0) > 0 || (v?.textureTransformBinds?.length || 0) > 0
          if (!binds.length && !hasMat) continue
          let md = hasMat ? 0.01 : 0
          for (const b of binds) {
            const meshIdx = gltf.nodes?.[b.node]?.mesh
            if (meshIdx !== undefined) md = Math.max(md, targetMaxDisp(meshIdx, b.index) * (b.weight ?? 1))
          }
          if (md <= 0.0005 && !hasMat) continue
          const sig = binds.map((b) => `${b.node}:${b.index}`).sort().join(',')
          record([k, k.toLowerCase()], md, sig)
        }
      }
      if (active.has('happy')) record(['smile'], dispByName.get('happy') || 0.01, sigByName.get('happy') || '')
      return { active, dispByName, sigByName }
    }
  } catch {}
  return null
}
