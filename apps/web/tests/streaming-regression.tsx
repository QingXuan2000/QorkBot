import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ConversationView } from '../src/components/ConversationView';
import { appendChatDelta, completeChat, reconcileConversation } from '../src/lib/chat-stream-state';
import type { Bot, UiMessage } from '../src/types';
import '../src/styles/tokens.css';
import '../src/styles/app.css';
import '../src/styles/motion.css';
import '../src/styles/lightbox.css';

const bot: Bot = { id: 'test', name: 'Test', lifecycleStatus: 'active', model: 'test',
  configRevision: 1, contextVersion: 1, historyRevision: 1, availability: 'available', lastAssistantMessage: null };
const paragraphs = Array.from({ length: 32 }, (_, i) =>
  `## ${i === 0 ? '一条刚刚苏醒的河' : i === 1 ? '桥下的旧长椅' : '河岸 ' + i}\n\n` +
  '雨后的河水缓缓流过，桥下的长椅还留着水珠。'.repeat(5));
const prose = ['# 雨后，沿着河岸走', ...paragraphs, '## 把今天带回去\n\n我带着面包回家。'].join('\n\n');
const wait = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms));
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

function Regression() {
  const [messages, setMessages] = useState<UiMessage[]>([{ id: 'user', role: 'user', content: '再来一篇长散文' }]);
  const [report, setReport] = useState('Running');
  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      const check = (ok: boolean, message: string) => { if (!ok) throw new Error(message); };
      const scroller = document.querySelector<HTMLElement>('.conversation-scroll')!;
      const bottomGap = () => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
      for (let i = 0; i < prose.length && !cancelled; i += 240) {
        flushSync(() => setMessages(old => appendChatDelta(old, 'live', prose.slice(i, i + 240))));
        await frame();
      }
      if (cancelled) return;
      await wait(700);
      check(bottomGap() < 4, 'Streaming did not follow the bottom');
      const heading = Array.from(scroller.querySelectorAll('h2')).find(el => el.textContent === '一条刚刚苏醒的河');
      check(!!heading, 'Missing heading during streaming');
      const height = scroller.scrollHeight;
      const top = scroller.scrollTop;
      const typography = () => {
        const paragraph = scroller.querySelector('.markdown-body p')!;
        const style = getComputedStyle(paragraph);
        return [style.fontFamily, style.fontSize, style.lineHeight, style.marginTop, style.marginBottom].join('|');
      };
      const textStyle = typography();
      flushSync(() => setMessages(old => completeChat(old, 'user', 'live', 'run', prose)));
      await frame();
      check(heading?.isConnected === true, 'Completion remounted the heading');
      check(typography() === textStyle, 'Completion changed typography');
      check(Math.abs(scroller.scrollHeight - height) < 5, 'Completion changed layout height');
      check(Math.abs(scroller.scrollTop - top) < 5, 'Completion jumped');
      for (let i = 0; i < 5; i++) {
        await frame();
        check(Math.abs(scroller.scrollTop - top) < 5, 'Completion jumped on a later frame');
      }
      flushSync(() => setMessages(old => reconcileConversation(old, [
        { id: 'db-user', role: 'user', content: '再来一篇长散文' },
        { id: 'db-reply', role: 'assistant', content: prose },
      ])));
      await frame();
      check(heading?.isConnected === true, 'History sync remounted the heading');
      check(bottomGap() < 4, 'History sync lost the bottom');
      flushSync(() => setMessages(old => [...old, { id: 'live2', role: 'assistant', content: '开始', streaming: true }]));
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -500, bubbles: true }));
      scroller.scrollTop -= 600;
      await frame();
      const readingTop = scroller.scrollTop;
      flushSync(() => setMessages(old => appendChatDelta(old, 'live2', '\n\n' + prose)));
      await wait(700);
      flushSync(() => setMessages(old => completeChat(old, 'none', 'live2', 'run2', '开始\n\n' + prose)));
      await wait(300);
      check(Math.abs(scroller.scrollTop - readingTop) < 5, 'Manual reading position was lost');
      setReport('PASS: streaming, completion, history sync and manual reading');
    };
    void run().catch(error => setReport('FAIL: ' + String(error)));
    return () => { cancelled = true; };
  }, []);
  return <><div style={{ height: '80vh' }}><ConversationView bot={bot} messages={messages}
    loading={false} sending={false} error={undefined} onReload={() => {}} composer={null} /></div>
    <output>{report}</output></>;
}
createRoot(document.getElementById('root')!).render(<Regression />);
