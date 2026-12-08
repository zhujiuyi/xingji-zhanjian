import { useEffect, useRef, useState } from 'react';
import { clampQuantity } from './dragDrop';
import { Modal } from './widgets';

/**
 * 数量框（《系统流程补遗》1.5）：只能输入正整数，超过上限自动改为上限并提示。
 * 用于 Shift 拖动、拆分。
 */
export function QuantityDialog(props: { title: string; max: number; initial?: number; okText?: string; onOk: (n: number) => void; onCancel: () => void }) {
  const init = clampQuantity(String(props.initial ?? props.max), props.max);
  const [text, setText] = useState(init.text);
  const [note, setNote] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const value = clampQuantity(text, props.max).value;
  const submit = () => {
    if (value == null) return setNote('请输入正整数');
    props.onCancel();
    props.onOk(value);
  };
  return (
    <Modal onCancel={props.onCancel}>
      <div className="dlg-title">{props.title}</div>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        <input
          ref={input}
          className="mono"
          inputMode="numeric"
          value={text}
          style={{ flex: 1 }}
          onChange={(e) => {
            const r = clampQuantity(e.target.value, props.max);
            setText(r.text);
            setNote(r.note);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit();
          }}
        />
        <button onClick={() => (setText(String(props.max)), setNote(null))}>最大</button>
      </div>
      <div className="note">{note ?? `1～${props.max.toLocaleString()}`}</div>
      <div className="btns">
        <button onClick={props.onCancel}>取消</button>
        <button className="active" disabled={value == null} onClick={submit}>
          {props.okText ?? '确定'}
        </button>
      </div>
    </Modal>
  );
}
