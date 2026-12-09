import { join } from 'node:path';
import type { GmMapEdit, GmMapExport, GmMapView } from '@xj/shared/admin/types';
import type { StarMap } from '@xj/shared/world/starMap';
import type { MapGenParams } from '../../../tools/src/mapgen/params';
import { REPO_ROOT, type Queryable } from '../db/db';
import { conflict, invalid, missing } from './inputs';

interface Draft {
  revision: number;
  edits: GmMapEdit[];
}

export class GmStarMap {
  private params: MapGenParams | undefined;
  private readonly skyboxes: string[];
  private readonly planetVisuals: string[];

  constructor(private readonly base: StarMap) {
    this.skyboxes = [...new Set(Object.values(base.systems).map((s) => s.skybox))].sort();
    this.planetVisuals = [...new Set(Object.values(base.planets).map((p) => p.visual))].sort();
  }

  async view(q: Queryable): Promise<GmMapView> {
    const draft = await this.draft(q);
    return { baseVersion: this.base.version, revision: draft.revision, map: this.apply(draft.edits), skyboxes: this.skyboxes, planetVisuals: this.planetVisuals };
  }

  async edit(q: Queryable, edit: GmMapEdit, base: string, revision: number, at: number): Promise<number> {
    if (base !== this.base.version) return conflict('星图基础版本已更新');
    await q.query('insert into gm_map_draft (map_version, updated_at) values ($1, $2) on conflict do nothing', [base, at]);
    const draft = await this.draft(q, true);
    if (draft.revision !== revision) return conflict('星图草稿已更新，请重新加载');
    this.checkEdit(edit);
    const edits = draft.edits.filter((p) => p.id !== edit.id || p.kind !== edit.kind);
    if (edit.kind === 'system' && !edit.py) {
      const { pinyinInitials } = await import('../../../tools/src/mapgen/naming');
      edits.push({ ...edit, py: pinyinInitials(edit.name) });
    } else edits.push(edit);
    await this.validate(this.apply(edits));
    const next = revision + 1;
    await q.query('update gm_map_draft set revision = $2, edits = $3::jsonb, updated_at = $4 where map_version = $1', [base, next, JSON.stringify(edits), at]);
    return next;
  }

  async export(q: Queryable, base: string, revision: number): Promise<GmMapExport> {
    if (base !== this.base.version) return conflict('星图基础版本已更新');
    const draft = await this.draft(q);
    if (draft.revision !== revision) return conflict('星图草稿已更新，请重新加载');
    const map = this.apply(draft.edits);
    await this.validate(map);
    const { computeMapVersion } = await import('../../../tools/src/mapgen/generate');
    map.version = computeMapVersion(map);
    return { path: 'config/starMap/universe.json', map };
  }

  private async draft(q: Queryable, lock = false): Promise<Draft> {
    const [r] = await q.query<Draft>(`select revision, edits from gm_map_draft where map_version = $1${lock ? ' for update' : ''}`, [this.base.version]);
    return r ?? { revision: 0, edits: [] };
  }

  private checkEdit(edit: GmMapEdit): void {
    if (edit.kind === 'system') {
      if (!this.base.systems[edit.id]) return missing('星系不存在');
      if (!this.skyboxes.includes(edit.skybox)) return invalid('天空盒未在现有星图中使用');
    } else if (edit.kind === 'planet') {
      if (!this.base.planets[edit.id]) return missing('行星不存在');
      if (!this.planetVisuals.includes(edit.visual)) return invalid('行星贴图未在现有星图中使用');
    } else if (!this.base.stations[edit.id]) return missing('空间站不存在');
  }

  private async validate(map: StarMap): Promise<void> {
    const [{ loadMapGenParams }, { validateStarMap }] = await Promise.all([import('../../../tools/src/mapgen/params'), import('../../../tools/src/mapgen/validate')]);
    const params = this.params ??= loadMapGenParams(join(REPO_ROOT, 'config/starMap'));
    const problems = validateStarMap(map, params);
    if (problems.length) invalid(problems.slice(0, 4).join('；'));
  }

  private apply(edits: readonly GmMapEdit[]): StarMap {
    const map: StarMap = { ...this.base, systems: { ...this.base.systems }, planets: { ...this.base.planets }, stations: { ...this.base.stations } };
    for (const edit of edits) {
      if (edit.kind === 'system') map.systems[edit.id] = { ...map.systems[edit.id], name: edit.name, py: edit.py, skybox: edit.skybox };
      else if (edit.kind === 'planet') map.planets[edit.id] = { ...map.planets[edit.id], name: edit.name, visual: edit.visual };
      else map.stations[edit.id] = { ...map.stations[edit.id], name: edit.name };
    }
    return map;
  }
}
