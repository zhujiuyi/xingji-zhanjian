/** ThreatQuery（560）：当前配置中的威胁单位。 */
export interface ThreatQueryResult {
  units: { key: string; name: string; faction: string }[];
}

/** AnomalyQuery（570）：当前星系中尚未清理的公开异常空间。条目 id 是星系内站点编号。 */
export interface AnomalyQueryResult {
  sites: { id: number; systemId: number; name: string; tier: number }[];
}

/** WorldEventQuery（580）：已经开始且未完成的世界事件。stageEndsAt 为 UTC 毫秒。 */
export interface WorldEventQueryResult {
  events: { id: number; kind: string; stage: string; systemIds: number[]; stageEndsAt: number }[];
}

/** RaidQuery（590）：当前角色已参加的团队空间实例。 */
export interface RaidQueryResult {
  instances: { id: number; templateKey: string; systemId: number; stage: number; status: string }[];
}
