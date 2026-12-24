import { BrandMark } from './BrandMark';

export function BotGate() {
  return (
    <section className="bot-gate bot-gate-select" aria-label="对话区域">
      <div className="gate-emblem" aria-hidden="true">
        <BrandMark size={52} className="gate-brand" />
      </div>
    </section>
  );
}
