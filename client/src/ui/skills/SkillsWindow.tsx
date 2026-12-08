import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/** 技能窗口（M4 任务 15 实现）：900×640，左技能目录 50% / 右训练队列和训练点 50%（《系统流程补遗》4.4）。任务 1 只是空壳。 */
export function SkillsWindow() {
  return (
    <Window id="skills-m4" title="技能" def={{ x: 160, y: 70, w: 900, h: 640 }} extra={<button onClick={() => toggleWindowKey('skills')}>×</button>}>
      <div style={{ padding: 24, color: 'var(--text2)' }}>建设中</div>
    </Window>
  );
}
