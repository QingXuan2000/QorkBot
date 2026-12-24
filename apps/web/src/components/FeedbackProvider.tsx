import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import '../styles/feedback.css';

type Tone = 'success' | 'error' | 'info';
type Notice = { id: number; message: string; tone: Tone };
type Confirmation = { message: string; resolve: (answer: boolean) => void };
interface Feedback {
  notify: (message: string, tone?: Tone) => void;
  confirm: (message: string) => Promise<boolean>;
}
const Context = createContext<Feedback | null>(null);
export function useFeedback() {
  const value = useContext(Context);
  if (!value) throw new Error('FeedbackProvider is required.');
  return value;
}

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [notices, setNotices] = useState<Notice[]>([]);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const pending = useRef<Confirmation | undefined>(undefined);
  const sequence = useRef(0);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const cancelButton = useRef<HTMLButtonElement>(null);
  const dismiss = useCallback((id: number) => {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setNotices(current => current.filter(item => item.id !== id));
  }, []);
  const notify = useCallback((message: string, tone: Tone = 'info') => {
    if (!message) return;
    const id = ++sequence.current;
    setNotices(current => [...current.filter(item => item.message !== message).slice(-3), { id, message, tone }]);
    timers.current.set(id, setTimeout(() => dismiss(id), tone === 'error' ? 8000 : 5000));
  }, [dismiss]);
  const confirm = useCallback((message: string) => new Promise<boolean>(resolve => {
    if (pending.current) { resolve(false); return; }
    const request = { message, resolve };
    pending.current = request;
    setConfirmation(request);
  }), []);
  const answer = useCallback((value: boolean) => {
    const request = pending.current;
    pending.current = undefined;
    setConfirmation(undefined);
    request?.resolve(value);
  }, []);
  useEffect(() => {
    if (!confirmation) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelButton.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); answer(false); }
      if (event.key === 'Tab') {
        const buttons = document.querySelectorAll<HTMLButtonElement>('.feedback-confirm button');
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => { window.removeEventListener('keydown', onKey, true); previous?.focus(); };
  }, [confirmation, answer]);
  useEffect(() => () => {
    for (const timer of timers.current.values()) clearTimeout(timer);
    timers.current.clear();
    pending.current?.resolve(false);
    pending.current = undefined;
  }, []);
  return <Context.Provider value={{ notify, confirm }}>
    {children}
    {createPortal(<div className="feedback-toasts" aria-live="polite">
      <AnimatePresence initial={false}>{notices.map(item => {
        const Icon = item.tone === 'error' ? AlertCircle : item.tone === 'success' ? CheckCircle2 : Info;
        return <motion.div className="feedback-toast" data-tone={item.tone} key={item.id} role={item.tone === 'error' ? 'alert' : 'status'}
          initial={{ opacity: 0, x: 16, scale: 0.98 }} animate={{ opacity: 1, x: 0, scale: 1 }}
          exit={{ opacity: 0, x: 12 }} transition={{ duration: 0.18 }}>
          <Icon size={18} /><span>{item.message}</span>
          <button type="button" aria-label="关闭通知" onClick={() => dismiss(item.id)}><X size={15} /></button>
        </motion.div>;
      })}</AnimatePresence>
    </div>, document.body)}
    {createPortal(<AnimatePresence>{confirmation ? <motion.div className="feedback-overlay"
      initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.16 }}
      onMouseDown={event => {
      if (event.target === event.currentTarget) answer(false);
    }}>
      <div className="g2-feedback-frame">
      <motion.div className="feedback-confirm" role="alertdialog" aria-modal="true" aria-labelledby="feedback-confirm-title" aria-describedby="feedback-confirm-message"
        initial={{ y: 10, scale: 0.98 }} animate={{ y: 0, scale: 1 }} exit={{ y: 6, scale: 0.985 }}
        transition={{ type: 'spring', stiffness: 420, damping: 34 }}>
        <h2 id="feedback-confirm-title">确认操作</h2>
        <p id="feedback-confirm-message">{confirmation.message}</p>
        <div className="feedback-confirm-actions">
          <button ref={cancelButton} className="button button-secondary" type="button" onClick={() => answer(false)}>取消</button>
          <button className="button button-primary" type="button" onClick={() => answer(true)}>确认</button>
        </div>
      </motion.div>
      </div>
    </motion.div> : null}</AnimatePresence>, document.body)}
  </Context.Provider>;
}
