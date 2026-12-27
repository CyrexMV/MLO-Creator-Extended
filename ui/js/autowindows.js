// Automatic Window Detection & One-Click Window Cutout ("Automatisches Fenstererkennungssystem").
// Scans the imported building model's geometry, materials/shaders and recessed facade patches to detect windows automatically,
// previews them in 3D, and cuts/clears all detected windows in a single click so window models can be dropped right in.
window.MLO = window.MLO || {};
(function (M) {
    'use strict';
    const { el, Model } = M, S = Model.state, bus = Model.bus;
    const IM = () => M.ImportModel;
    const r3 = (v) => Math.round(v * 1000) / 1000;
    const f2 = (v, d) => (v == null || isNaN(v)) ? '' : (+v).toFixed(d == null ? 2 : d);
    const randId = () => Math.random().toString(36).slice(2, 7);
    const toast = (t, k) => bus.emit('toast', { text: t, kind: k });

    const WIN_MAT_RX = /(window|win_|_win|win\d|glass|glz|glaze|pane|sash|vitrine|shopfront|storefront|emissive|emis|curtain|blind|shutter|fenst)/i;
    const NOT_WIN_RX = /(^|[^a-z])(door|garage|gate|roof|shingle|slate|floor|carpet|grass|bush|hedge|tree|leaf|bark|road|asphalt|concrete_floor|ceiling|stair)(?![a-z])/i;

    const AW = M.AutoWindows = {
        cands: [],
        hoverId: null,
        opts: {
            floorOnly: false,      // false = scan whole active building, true = active floor height band only
            includeRecessed: true, // also detect recessed rectangular window patches on atlas textures
            includeShop: true,     // include floor-to-ceiling shopfront / panorama glass
            mode: 'clear',         // 'clear' = freistellen (clean open hole ready for window model), 'glass' = fill with default glass & frame
            autoModel: ''          // optional .glb model id to auto-insert right away
        }
    };

    // Normalizes an angle in radians to [-PI, PI]
    function normAng(a) {
        while (a <= -Math.PI) a += Math.PI * 2;
        while (a > Math.PI) a -= Math.PI * 2;
        return a;
    }

    // Parallel check (same or opposite facing normal, within ~10 deg)
    function samePlaneDir(y1, y2) {
        let d = Math.abs(normAng(y1 - y2));
        d = Math.min(d, Math.abs(Math.PI - d));
        return d < 0.18;
    }

    // Scans the active building (or whole target model) for windows
    AW.detect = function (quiet) {
        const im = IM();
        if (!im || !im.loaded || S.project.kind !== 'import') {
            AW.cands = [];
            if (!quiet) toast('Importiere zuerst ein Gebäudemodell.', 'warn');
            return [];
        }
        const m = im.targetModel();
        if (!m) { AW.cands = []; return []; }

        const P = S.project, I = P.import, H = P.settings.ceilH || 2.45;
        const dels = new Set((I.deletes || []).map(d => d[0] + ':' + d[1]));
        const isolating = im.isolating(), mem = isolating ? im.member : null;

        // 1. Transform all relevant upright triangles into shell space
        const allTris = []; // { gi, g, t, p:[9], nx, ny, nz, yaw, cx, cy, cz, area, winMat, reveal }
        const revealSegs = []; // perpendicular thin jamb/sill/lintel faces used to verify recessed atlas windows

        m.geoms.forEach((g, gi) => {
            const matStr = ((g.texName || '') + ' ' + (g.shader || '')).toLowerCase();
            const isWinMat = WIN_MAT_RX.test(matStr) && !NOT_WIN_RX.test(matStr);
            const isExcluded = NOT_WIN_RX.test(matStr) && !WIN_MAT_RX.test(matStr);
            if (isExcluded) return;
            // skip removed whole parts
            if ((I.parts || []).some(pr => pr.f === m.file && pr.g === g.g)) return;

            const nv = g.pos.length / 3, sh = new Float32Array(nv * 3);
            for (let i = 0; i < nv; i++) {
                const s = im.toShell(g.pos[i * 3], g.pos[i * 3 + 1], g.pos[i * 3 + 2]);
                sh[i * 3] = s[0]; sh[i * 3 + 1] = s[1]; sh[i * 3 + 2] = s[2];
            }
            const ix = g.idx, mgi = mem ? mem[gi] : null;
            for (let ti = 0; ti + 2 < ix.length; ti += 3) {
                const t = ti / 3;
                if (mgi && !mgi[t]) continue;
                if (dels.has(g.g + ':' + t)) continue;
                const a = ix[ti] * 3, b = ix[ti + 1] * 3, c = ix[ti + 2] * 3;
                const ax = sh[a], ay = sh[a + 1], az = sh[a + 2];
                const bx = sh[b], by = sh[b + 1], bz = sh[b + 2];
                const cx = sh[c], cy = sh[c + 1], cz = sh[c + 2];
                const ux = bx - ax, uy = by - ay, uz = bz - az;
                const vx = cx - ax, vy = cy - ay, vz = cz - az;
                const crx = uy * vz - uz * vy, cry = uz * vx - ux * vz, crz = ux * vy - uy * vx;
                const l = Math.hypot(crx, cry, crz);
                if (l < 1e-4) continue;
                const nx = crx / l, ny = cry / l, nz = crz / l;
                const mx = (ax + bx + cx) / 3, my = (ay + by + cy) / 3, mz = (az + bz + cz) / 3;
                if (AW.opts.floorOnly && (mz < -0.25 || mz > H + 0.45)) continue;

                // Horizontal sill/lintel strips help confirm recessed windows
                if (Math.abs(nz) > 0.82) {
                    const wxy = Math.hypot( Math.max(ax, bx, cx) - Math.min(ax, bx, cx), Math.max(ay, by, cy) - Math.min(ay, by, cy) );
                    if (wxy >= 0.35 && wxy <= 5.0 && l * 0.5 <= 1.2) {
                        revealSegs.push({ x: mx, y: my, z: mz, kind: nz > 0 ? 'sill' : 'head' });
                    }
                    continue;
                }
                if (Math.abs(nz) > 0.30) continue; // skip sloped roofs

                const nh = Math.hypot(nx, ny); if (nh < 0.5) continue;
                const yaw = Math.atan2(-nx, ny);
                allTris.push({
                    gi, g: g.g, t, tex: g.texName || '', shader: g.shader || '',
                    p: [ax, ay, az, bx, by, bz, cx, cy, cz],
                    nx: nx / nh, ny: ny / nh, nz, yaw,
                    cx: mx, cy: my, cz: mz, area: l * 0.5, winMat: isWinMat
                });
            }
        });

        if (!allTris.length) {
            AW.cands = [];
            if (!quiet) toast('Keine passenden Wand-/Fensterflächen im Modell gefunden.', 'warn');
            return [];
        }

        // 2. Build spatial edge-connected coplanar patches within each geometry
        const byGeom = new Map();
        allTris.forEach((tr, idx) => {
            let l = byGeom.get(tr.g); if (!l) byGeom.set(tr.g, l = []);
            tr.idx = idx; l.push(tr);
        });

        const rawPatches = [];
        byGeom.forEach((list, gId) => {
            // Weld vertices at 2mm precision
            const vMap = new Map(), eMap = new Map(), adj = list.map(() => []);
            const vId = (x, y, z) => {
                const k = Math.round(x * 500) + ',' + Math.round(y * 500) + ',' + Math.round(z * 500);
                let id = vMap.get(k); if (id === undefined) { id = vMap.size; vMap.set(k, id); }
                return id;
            };
            list.forEach((tr, li) => {
                const p = tr.p;
                const vs = [vId(p[0], p[1], p[2]), vId(p[3], p[4], p[5]), vId(p[6], p[7], p[8])];
                for (let e = 0; e < 3; e++) {
                    const a = vs[e], b = vs[(e + 1) % 3]; if (a === b) continue;
                    const ek = a < b ? a + '_' + b : b + '_' + a;
                    let arr = eMap.get(ek); if (!arr) eMap.set(ek, arr = []);
                    arr.forEach(oi => { adj[li].push(oi); adj[oi].push(li); });
                    arr.push(li);
                }
            });

            const seen = new Uint8Array(list.length);
            for (let i = 0; i < list.length; i++) {
                if (seen[i]) continue;
                const seed = list[i], d0 = seed.nx * seed.cx + seed.ny * seed.cy + seed.nz * seed.cz;
                const q = [i], comp = []; seen[i] = 1;
                while (q.length) {
                    const cur = q.pop(), ct = list[cur]; comp.push(ct);
                    for (const nb of adj[cur]) {
                        if (seen[nb]) continue;
                        const nt = list[nb];
                        // Same normal direction (or opposite for double-sided glass)
                        const dot = ct.nx * nt.nx + ct.ny * nt.ny + ct.nz * nt.nz;
                        if ( (seed.winMat ? Math.abs(dot) : dot) < 0.985 ) continue;
                        const dn = Math.abs(seed.nx * nt.cx + seed.ny * nt.cy + seed.nz * nt.cz - d0);
                        if (dn > 0.045) continue;
                        seen[nb] = 1; q.push(nb);
                    }
                }
                rawPatches.push(measurePatch(comp));
            }
        });

        function measurePatch(tris) {
            let nx = 0, ny = 0, area = 0, winArea = 0;
            const ref = tris[0];
            tris.forEach(tr => {
                const s = (tr.nx * ref.nx + tr.ny * ref.ny) >= 0 ? 1 : -1;
                nx += tr.nx * s * tr.area; ny += tr.ny * s * tr.area;
                area += tr.area; if (tr.winMat) winArea += tr.area;
            });
            const nl = Math.hypot(nx, ny) || 1; nx /= nl; ny /= nl;
            const yaw = Math.atan2(-nx, ny), cs = Math.cos(yaw), sn = Math.sin(yaw);
            let u0 = 1e9, u1 = -1e9, z0 = 1e9, z1 = -1e9, n0 = 1e9, n1 = -1e9, ns = 0, cnt = 0;
            tris.forEach(tr => {
                for (let k = 0; k < 9; k += 3) {
                    const x = tr.p[k], y = tr.p[k + 1], z = tr.p[k + 2];
                    const u = x * cs + y * sn, n = -x * sn + y * cs;
                    if (u < u0) u0 = u; if (u > u1) u1 = u;
                    if (z < z0) z0 = z; if (z > z1) z1 = z;
                    if (n < n0) n0 = n; if (n > n1) n1 = n;
                    ns += n; cnt++;
                }
            });
            const uc = (u0 + u1) / 2, nc = ns / Math.max(1, cnt);
            return {
                tris, winMat: winArea >= area * 0.5,
                tex: ref.tex, shader: ref.shader,
                nx, ny, yaw, cs, sn,
                u0, u1, z0, z1, n0, n1, nc,
                w: u1 - u0, h: z1 - z0, area,
                cx: uc * cs - nc * sn, cy: uc * sn + nc * cs, zb: z0
            };
        }

        // 3. Merge multi-pane window sub-patches that belong to the same window unit
        // (e.g. left & right casement panes, upper & lower sash panes, or inner & outer glass layers)
        const winMatPatches = rawPatches.filter(p => p.winMat && p.w >= 0.14 && p.w <= 8.5 && p.h >= 0.14 && p.h <= 4.2);
        const usedW = new Uint8Array(winMatPatches.length);
        const mergedUnits = [];

        for (let i = 0; i < winMatPatches.length; i++) {
            if (usedW[i]) continue;
            usedW[i] = 1;
            let curTris = winMatPatches[i].tris.slice();
            let cur = winMatPatches[i];
            let grown = true;
            while (grown) {
                grown = false;
                for (let j = 0; j < winMatPatches.length; j++) {
                    if (usedW[j]) continue;
                    const o = winMatPatches[j];
                    if (!samePlaneDir(cur.yaw, o.yaw)) continue;
                    // Check normal distance and along-wall / vertical proximity
                    const dx = o.cx - cur.cx, dy = o.cy - cur.cy;
                    const du = dx * cur.cs + dy * cur.sn, dn = -dx * cur.sn + dy * cur.cs;
                    if (Math.abs(dn) > 0.24) continue; // within 24 cm depth (double glazing / inner + outer window layers)
                    const gapU = Math.max(0, Math.abs(du) - (cur.w + o.w) / 2);
                    const curZm = cur.zb + cur.h / 2, oZm = o.zb + o.h / 2;
                    const gapZ = Math.max(0, Math.abs(oZm - curZm) - (cur.h + o.h) / 2);
                    // Merge if overlapping (front/back layer) or separated only by a thin mullion bar (<= 11 cm) without becoming a giant curtain wall (> 4.2m)
                    const overlap = gapU <= 0.02 && gapZ <= 0.02;
                    const mullionJoin = (gapU <= 0.11 && Math.abs(o.zb - cur.zb) < 0.12 && Math.abs(o.h - cur.h) < 0.15)
                        || (gapZ <= 0.11 && Math.abs(du) < 0.12 && Math.abs(o.w - cur.w) < 0.15);
                    if (!overlap && !mullionJoin) continue;
                    const test = measurePatch(curTris.concat(o.tris));
                    if (!overlap && (test.w > 3.8 || test.h > 3.4)) continue;
                    usedW[j] = 1;
                    curTris = test.tris;
                    cur = test;
                    grown = true;
                }
            }
            mergedUnits.push(Object.assign(cur, { source: 'material' }));
        }

        // 4. Optional Signal B: Recessed rectangular window patches on building facades using shared/atlas textures
        if (AW.opts.includeRecessed) {
            const wallPatches = rawPatches.filter(p => !p.winMat && p.w >= 0.45 && p.w <= 3.4 && p.h >= 0.45 && p.h <= 2.6 && p.zb >= 0.38);
            const bigWalls = rawPatches.filter(p => !p.winMat && p.area >= 3.0 && p.w >= 2.0 && p.h >= 1.8);
            wallPatches.forEach(p => {
                const rectFill = p.area / Math.max(1e-4, p.w * p.h);
                if (rectFill < 0.80 || rectFill > 1.15) return; // must be a clean rectangular quad/patch
                // Must sit slightly recessed (2 cm .. 35 cm) behind a larger coplanar facade wall AND have sill/head reveals nearby
                const hostWall = bigWalls.find(bw => {
                    if (bw === p) return false;
                    if (bw.nx * p.nx + bw.ny * p.ny < 0.96) return false;
                    const dx = p.cx - bw.cx, dy = p.cy - bw.cy;
                    const du = dx * bw.cs + dy * bw.sn, dn = dx * bw.nx + dy * bw.ny;
                    // recessed inward relative to outward normal => dn between -0.36 and -0.015
                    if (dn > -0.015 || dn < -0.36) return false;
                    if (Math.abs(du) > bw.w / 2 - p.w * 0.25) return false;
                    return p.zb >= bw.zb + 0.25 && (p.zb + p.h) <= (bw.zb + bw.h + 0.10);
                });
                if (!hostWall) return;
                // Confirm at least one horizontal sill/head reveal strip near this patch
                const hasReveal = revealSegs.some(rs => {
                    const dx = rs.x - p.cx, dy = rs.y - p.cy;
                    const du = Math.abs(dx * p.cs + dy * p.sn), dn = Math.abs(-dx * p.sn + dy * p.cs);
                    return du <= p.w / 2 + 0.15 && dn <= 0.35 && (Math.abs(rs.z - p.zb) < 0.15 || Math.abs(rs.z - (p.zb + p.h)) < 0.15);
                });
                if (!hasReveal) return;
                // Skip if already covered by a material-detected window
                const dup = mergedUnits.some(u => samePlaneDir(u.yaw, p.yaw) && Math.hypot(u.cx - p.cx, u.cy - p.cy) < Math.max(u.w, p.w) * 0.6 && Math.abs((u.zb + u.h / 2) - (p.zb + p.h / 2)) < 0.5);
                if (!dup) mergedUnits.push(Object.assign(p, { source: 'recessed' }));
            });
        }

        // 5. Filter by realistic window dimensions & exclude existing cutters / fits
        const existing = (I.cutters || []).concat((I.fits || []).map(f => ({ cx: f.cx, cy: f.cy, zb: f.zb, w: f.w, h: f.h, yaw: f.yaw })));
        const out = [];

        mergedUnits.forEach(u => {
            if (u.w < 0.32 || u.w > 7.5 || u.h < 0.30 || u.h > 3.8) return;
            // Distinguish floor-level doors vs shopfront/floor-to-ceiling windows
            if (u.zb < 0.22) {
                if (!AW.opts.includeShop) return;
                // Standard single-door-shaped patch starting at floor (0.7..1.15m wide x 1.85..2.35m tall) could be a glass door unless wide or explicitly window
                const doorShaped = u.w >= 0.68 && u.w <= 1.15 && u.h >= 1.82 && u.h <= 2.35 && !/window|win_|_win|shop|vitrine/i.test(u.tex);
                if (doorShaped) return;
            }
            // Skip if an existing cutter/fit already covers this spot
            const already = existing.some(k => {
                if (!samePlaneDir(k.yaw || 0, u.yaw)) return false;
                const dx = u.cx - k.cx, dy = u.cy - k.cy;
                const du = Math.abs(dx * u.cs + dy * u.sn), dn = Math.abs(-dx * u.sn + dy * u.cs);
                const dz = Math.abs((u.zb + u.h / 2) - ((k.zb || 0) + (k.h || 1) / 2));
                return du < (u.w + (k.w || 1)) * 0.42 && dn < 0.85 && dz < (u.h + (k.h || 1)) * 0.42;
            });
            if (already) return;

            // Group triangles by geometry id so multi-geom windows delete & restore cleanly
            const byG = new Map();
            u.tris.forEach(tr => {
                let arr = byG.get(tr.g); if (!arr) byG.set(tr.g, arr = []);
                arr.push(tr.t);
            });
            let mainG = u.tris[0].g, mainCnt = 0;
            byG.forEach((arr, gId) => { if (arr.length > mainCnt) { mainCnt = arr.length; mainG = gId; } });
            const more = [];
            byG.forEach((arr, gId) => { if (gId !== mainG) arr.forEach(t => more.push([gId, t])); });

            // Snap yaw to exact grid 90° when within 2 degrees so orthogonal walls cut cleanly
            let yaw = u.yaw;
            const deg = yaw * 180 / Math.PI, q90 = ((deg % 90) + 90) % 90;
            if (Math.min(q90, 90 - q90) < 2.0) yaw = Math.round(yaw / (Math.PI / 2)) * (Math.PI / 2);

            out.push({
                id: 'aw_' + randId(),
                on: true,
                source: u.source,
                tex: u.tex || u.shader || 'window',
                cx: r3(u.cx), cy: r3(u.cy), zb: r3(u.zb),
                w: r3(u.w), h: r3(u.h), d: 0.85, yaw: r3(yaw),
                triCount: u.tris.length,
                g: mainG,
                tris: byG.get(mainG),
                more
            });
        });

        // Sort neatly: bottom-to-top floor, then around building perimeter
        out.sort((a, b) => (Math.round(a.zb) - Math.round(b.zb)) || (Math.atan2(a.cy, a.cx) - Math.atan2(b.cy, b.cx)));
        AW.cands = out;
        if (!quiet) {
            if (out.length) toast(out.length + ' Fenster automatisch erkannt! Klicke auf „Alle Fenster freistellen“, um sie sofort zu öffnen.', 'ok');
            else toast('Keine neuen ungeöffneten Fenster erkannt (bereits freigestellt oder Filter prüfen).', 'warn');
        }
        M.UI.renderLeft();
        return out;
    };

    // One-click cutout of all selected detected windows ("Alle Fenster auf einmal freistellen")
    AW.cutAll = function () {
        const im = IM();
        const active = AW.cands.filter(c => c.on);
        if (!active.length) {
            // If user hasn't scanned yet, scan and immediately cut!
            const scanned = AW.detect(true);
            if (!scanned.length) { toast('Keine Fenster zum Freistellen gefunden.', 'warn'); return 0; }
            return AW.cutAll();
        }
        const clearOnly = AW.opts.mode !== 'glass';
        const autoModelId = AW.opts.autoModel || '';
        const fitMod = (autoModelId && M.FitModels) ? M.FitModels.model(autoModelId) : null;

        let count = 0, placedFits = 0;
        Model.edit(P => {
            const I = P.import;
            const have = new Set((I.deletes || []).map(d => d[0] + ':' + d[1]));
            active.forEach(c => {
                const added = [], moreAdded = [];
                c.tris.forEach(t => {
                    const key = c.g + ':' + t;
                    if (!have.has(key)) { I.deletes.push([c.g, t]); have.add(key); added.push(t); }
                });
                (c.more || []).forEach(pair => {
                    const key = pair[0] + ':' + pair[1];
                    if (!have.has(key)) { I.deletes.push([pair[0], pair[1]]); have.add(key); moreAdded.push(pair); }
                });

                const extraSet = new Set(added.map(t => c.g + ':' + t).concat(moreAdded.map(p => p[0] + ':' + p[1])));
                const k = {
                    id: randId(),
                    type: 'window',
                    mesh: false,
                    clearedOnly: clearOnly,
                    frame: !clearOnly,
                    face: { g: c.g, tris: c.tris.slice(), added, more: moreAdded },
                    cx: c.cx, cy: c.cy, zb: c.zb,
                    w: c.w, h: c.h, d: c.d, yaw: c.yaw
                };
                k.dd = im.frameDepth(k, extraSet);
                I.cutters.push(k);
                count++;

                // Optional: also place the chosen .glb window model straight into every cleared opening!
                if (fitMod && M.FitModels) {
                    I.fits = I.fits || [];
                    const nx = -Math.sin(c.yaw), ny = Math.cos(c.yaw), dd = k.dd || 0;
                    I.fits.push({
                        id: randId(),
                        f: fitMod.f,
                        m: fitMod.id,
                        g: fitMod.gta ? fitMod.name : undefined,
                        kind: 'window',
                        cx: r3(c.cx + nx * dd),
                        cy: r3(c.cy + ny * dd),
                        zb: c.zb,
                        yaw: c.yaw,
                        w: c.w,
                        d: r3(Math.max(0.08, fitMod.size[1])),
                        h: c.h,
                        open: true
                    });
                    placedFits++;
                }
            });
        });

        // Remove cut windows from candidate preview list
        const cutIds = new Set(active.map(c => c.id));
        AW.cands = AW.cands.filter(c => !cutIds.has(c.id));
        if (placedFits > 0) {
            toast(count + ' Fenster freigestellt & direkt mit „' + fitMod.name + '“ bestückt! (Strg+Z macht rückgängig)', 'ok');
        } else if (clearOnly) {
            toast(count + ' Fenster mit einem Klick freigestellt! Du kannst jetzt direkt deine Fenstermodelle einsetzen.', 'ok');
        } else {
            toast(count + ' Fenster freigestellt und mit Glas & Rahmen gefüllt!', 'ok');
        }
        M.UI.renderLeft();
        M.UI.renderRight();
        return count;
    };

    // Batch-insert a chosen window model into ALL already-cleared empty window openings!
    AW.fillClearedWithModel = function (modelId) {
        if (!M.FitModels) return 0;
        const m = M.FitModels.model(modelId);
        if (!m) { toast('Wähle zuerst ein Fenstermodell aus.', 'warn'); return 0; }
        const I = S.project.import;
        const fits = I.fits || [];
        const emptyWins = (I.cutters || []).filter(k => k.type === 'window' && !fits.some(f => Math.hypot(f.cx - k.cx, f.cy - k.cy) < Math.max(0.4, k.w * 0.5) && Math.abs((f.zb + f.h / 2) - (k.zb + k.h / 2)) < 0.5));
        if (!emptyWins.length) { toast('Alle freigestellten Fenster haben bereits ein eingesetztes Fenstermodell.', 'warn'); return 0; }
        Model.edit(P => {
            P.import.fits = P.import.fits || [];
            emptyWins.forEach(k => {
                const dd = (IM() && IM().depthOf) ? IM().depthOf(k) : (k.dd || 0);
                const nx = -Math.sin(k.yaw), ny = Math.cos(k.yaw);
                k.clearedOnly = true;
                P.import.fits.push({
                    id: randId(),
                    f: m.f,
                    m: m.id,
                    g: m.gta ? m.name : undefined,
                    kind: 'window',
                    cx: r3(k.cx + nx * dd),
                    cy: r3(k.cy + ny * dd),
                    zb: k.zb,
                    yaw: k.yaw,
                    w: k.w,
                    d: r3(Math.max(0.08, m.size[1])),
                    h: k.h,
                    open: true
                });
            });
        });
        toast(emptyWins.length + ' freigestellte Fenster mit „' + m.name + '“ ausgestattet!', 'ok');
        M.UI.renderLeft();
        return emptyWins.length;
    };

    // Ray-pick a detected candidate in 3D view to toggle it on/off
    AW.pick = function (ray) {
        if (!AW.cands.length || !M.Tools || !M.Tools.api) return null;
        let best = null;
        AW.cands.forEach(c => {
            const cs = Math.cos(c.yaw), sn = Math.sin(c.yaw), ctr = [c.cx, c.cy, c.zb + c.h / 2];
            const ox = ray.o[0] - ctr[0], oy = ray.o[1] - ctr[1], oz = ray.o[2] - ctr[2];
            const lo = [ox * cs + oy * sn, -ox * sn + oy * cs, oz];
            const ld = [ray.d[0] * cs + ray.d[1] * sn, -ray.d[0] * sn + ray.d[1] * cs, ray.d[2]];
            const t = M.Tools.api.rayBox({ o: lo, d: ld }, [-c.w / 2 - 0.04, -0.18, -c.h / 2 - 0.04], [c.w / 2 + 0.04, 0.18, c.h / 2 + 0.04]);
            if (t != null && (!best || t < best.t)) best = { t, c };
        });
        return best;
    };

    // Draw detected window candidates in the 3D overlay
    AW.draw = function (R) {
        if (!AW.cands.length) return null;
        let hov = null;
        AW.cands.forEach(c => {
            const isHov = AW.hoverId === c.id;
            if (isHov) hov = c;
            const fill = c.on
                ? (isHov ? [0.25, 0.95, 0.85, 0.45] : [0.20, 0.88, 0.72, 0.26])
                : (isHov ? [0.65, 0.68, 0.75, 0.25] : [0.50, 0.54, 0.62, 0.10]);
            const edge = c.on
                ? (isHov ? [1.0, 1.0, 1.0, 1.0] : [0.30, 0.96, 0.80, 0.95])
                : [0.58, 0.62, 0.72, 0.55];
            R.ovOBox([c.cx, c.cy, c.zb + c.h / 2], c.w / 2, 0.06, c.h / 2, c.yaw, fill, edge);
        });
        if (hov) {
            return {
                text: (hov.on ? '✓ ' : '○ ') + 'Fenster ' + f2(hov.w) + ' × ' + f2(hov.h) + ' m (Klick: Auswahl umschalten)',
                at: [hov.cx, hov.cy, hov.zb + hov.h + 0.2]
            };
        }
        return null;
    };

    // Reusable UI panel block (shown in Auto-Window tool, Window tool, and Window/Door Models tool)
    AW.panel = function (root, compact) {
        const im = IM();
        const card = el('div', { class: 'aw-card' });
        card.append(el('div', { class: 'h' }, 'Auto-Fenstererkennung'));

        if (!im || !im.loaded) {
            card.append(el('div', { class: 'note' }, 'Importiere zuerst ein Gebäudemodell im Import-Tab.'));
            root.append(card);
            return;
        }

        const nAll = AW.cands.length, nOn = AW.cands.filter(c => c.on).length;
        const clearedEmpty = ((S.project.import && S.project.import.cutters) || []).filter(k => k.type === 'window' && k.clearedOnly).length;

        card.append(el('div', { class: 'note' },
            'Erkennt automatisch alle Fensterflächen des Gebäudes anhand von Glas-/Fenster-Shadern und eingelassenen Fassadenöffnungen und stellt sie mit einem Klick frei.'));

        // Mode choice: Clear only (ready for .glb window) vs Default Glass+Frame
        const modeRow = el('div', { class: 'row' },
            el('label', null, 'Modus'),
            M.UI.kit.seg([
                ['clear', 'Nur freistellen (für Modell)'],
                ['glass', 'Mit Glas & Rahmen']
            ], AW.opts.mode, v => { AW.opts.mode = v; M.UI.renderLeft(); })
        );
        card.append(modeRow);

        if (!compact) {
            const chk = (lbl, key) => el('label', { class: 'chk' }, el('input', {
                type: 'checkbox',
                checked: AW.opts[key] ? true : null,
                onchange: (e) => { AW.opts[key] = e.target.checked; if (AW.cands.length) AW.detect(true); }
            }), lbl);
            card.append(
                chk('Nur aktuelle Etage scannen', 'floorOnly'),
                chk('Eingelassene Textur-Atlas-Fenster erkennen', 'includeRecessed'),
                chk('Bodentiefe Schaufenster / Panoramafenster einbeziehen', 'includeShop')
            );
        }

        // Optional direct .glb window model selector
        const winModels = (M.FitModels && M.FitModels.models)
            ? M.FitModels.models().filter(m => M.FitModels.kindOf(m.f) === 'window')
            : [];
        if (winModels.length) {
            const sel = el('select', {
                class: 'grow',
                onchange: (e) => { AW.opts.autoModel = e.target.value; M.UI.renderLeft(); }
            },
                el('option', { value: '', selected: !AW.opts.autoModel ? true : null }, '— Kein Modell (später selbst einsetzen) —'),
                ...winModels.map(wm => el('option', { value: wm.id, selected: AW.opts.autoModel === wm.id ? true : null }, wm.name + ' (' + f2(wm.size[0], 1) + '×' + f2(wm.size[2], 1) + 'm)'))
            );
            card.append(el('div', { class: 'row' }, el('label', null, 'Auto-Modell'), sel));
        }

        // Action buttons: 1) Scan & Preview  2) ONE-CLICK "Alle Fenster freistellen"
        const btnRow = el('div', { class: 'row wrap', style: { marginTop: '8px' } });
        btnRow.append(
            el('button', {
                class: 'btn sm',
                onclick: () => AW.detect(false)
            }, nAll ? 'Neu scannen (' + nAll + ')' : 'Fenster scannen & anzeigen'),
            el('button', {
                class: 'btn sm primary',
                style: { flex: '1' },
                onclick: () => AW.cutAll()
            }, nOn ? ('Alle ' + nOn + ' Fenster jetzt freistellen') : '⚡ Alle Fenster auf einmal freistellen')
        );
        card.append(btnRow);

        // If there are already cleared window openings without a model and user picked a model, allow 1-click filling too
        if (clearedEmpty > 0 && AW.opts.autoModel) {
            card.append(el('div', { class: 'row', style: { marginTop: '6px' } },
                el('button', {
                    class: 'btn sm',
                    style: { width: '100%' },
                    onclick: () => AW.fillClearedWithModel(AW.opts.autoModel)
                }, 'Gewähltes Fenstermodell in ' + clearedEmpty + ' freigestellte Öffnung(en) einsetzen')
            ));
        }

        // Candidate list when scanned
        if (nAll > 0) {
            card.append(el('div', { class: 'row wrap', style: { marginTop: '8px' } },
                el('span', { class: 'note grow' }, nOn + ' von ' + nAll + ' erkannten Fenstern ausgewählt'),
                el('button', { class: 'btn sm', onclick: () => { AW.cands.forEach(c => { c.on = true; }); M.UI.renderLeft(); } }, 'Alle'),
                el('button', { class: 'btn sm', onclick: () => { AW.cands.forEach(c => { c.on = false; }); M.UI.renderLeft(); } }, 'Keine'),
                el('button', { class: 'btn sm', onclick: () => { AW.cands = []; M.UI.renderLeft(); } }, 'Ausblenden')
            ));
            if (!compact) {
                const list = el('div', { class: 'plist', style: { maxHeight: '190px' } });
                AW.cands.forEach((c, idx) => {
                    list.append(el('div', {
                        class: 'pitem',
                        style: { padding: '4px 8px', opacity: c.on ? '1' : '0.55', background: AW.hoverId === c.id ? 'var(--accent-soft)' : '' },
                        onmouseenter: () => { AW.hoverId = c.id; },
                        onmouseleave: () => { if (AW.hoverId === c.id) AW.hoverId = null; },
                        onclick: () => { c.on = !c.on; M.UI.renderLeft(); }
                    },
                        el('input', { type: 'checkbox', checked: c.on ? true : null, onclick: (e) => { e.stopPropagation(); c.on = e.target.checked; M.UI.renderLeft(); } }),
                        el('span', { class: 'grow', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                            '#' + (idx + 1) + ' · ' + f2(c.w) + '×' + f2(c.h) + ' m (Z ' + f2(c.zb, 1) + 'm)'),
                        el('span', { class: 'note' }, c.source === 'material' ? 'Glas/Tex' : 'Fassade'),
                        el('button', {
                            class: 'btn sm',
                            title: 'Kamera auf dieses Fenster richten',
                            onclick: (e) => {
                                e.stopPropagation();
                                const cam = M.App.renderer.camera;
                                cam.target = [c.cx, c.cy, c.zb + c.h / 2];
                                cam.dist = Math.min(cam.dist, 8);
                            }
                        }, '⌖')
                    ));
                });
                card.append(list);
            }
        }
        root.append(card);
    };
})(window.MLO);
