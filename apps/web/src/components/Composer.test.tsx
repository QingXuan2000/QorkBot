import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Composer } from './Composer';
import type { Bot } from '../types';

const bot: Bot = {
  id: 'bot-a',
  name: 'Demo',
  lifecycleStatus: 'enabled',
  model: 'default',
  configRevision: 1,
  contextVersion: 1,
  historyRevision: 1,
  availability: 'available',
  lastAssistantMessage: null,
};

function markup(value = '') {
  return renderToStaticMarkup(
    <Composer
      bot={bot}
      value={value}
      attachments={[]}
      attachmentsBusy={false}
      sending={false}
      onChange={() => {}}
      onSubmit={() => {}}
      onStop={() => {}}
      onAddFiles={() => {}}
      onRemoveAttachment={() => {}}
    />,
  );
}

describe('Composer', () => {
  it('keeps the input and the action buttons in one row', () => {
    const html = markup();
    expect((html.match(/class="composer-row"/g) ?? []).length).toBe(1);
    const row = html.slice(html.indexOf('class="composer-row"'));
    const textareaClose = row.indexOf('</textarea>');
    const actionsIndex = row.indexOf('class="composer-actions"');
    expect(textareaClose).toBeGreaterThan(-1);
    expect(actionsIndex).toBeGreaterThan(textareaClose);
    expect(row.slice(row.indexOf('<textarea'), actionsIndex)).toContain('composer-input');
  });

  it('keeps the add-file control immediately left of the send button', () => {
    const html = markup();
    const actions = html.slice(html.indexOf('composer-actions'));
    const addIndex = actions.indexOf('aria-label="添加文件"');
    const sendIndex = actions.indexOf('class="composer-send"');
    expect(addIndex).toBeGreaterThan(-1);
    expect(sendIndex).toBeGreaterThan(-1);
    expect(addIndex).toBeLessThan(sendIndex);
    // The add-file control is the direct predecessor of the send button.
    expect(actions.slice(0, sendIndex)).toMatch(/aria-label="添加文件"[\s\S]*<\/button><button $/);
  });

  it('labels the add-file control and keeps the disabled note below the row', () => {
    expect(markup('hello')).toContain('添加文件（单个不超过 3 MB）');
    const disabled = renderToStaticMarkup(
      <Composer
        bot={bot}
        value=""
        attachments={[]}
        attachmentsBusy={false}
        sending={false}
        disabledReason="网关不可用"
        onChange={() => {}}
        onSubmit={() => {}}
        onStop={() => {}}
        onAddFiles={() => {}}
        onRemoveAttachment={() => {}}
      />,
    );
    expect(disabled.indexOf('composer-disabled-note')).toBeGreaterThan(disabled.indexOf('composer-actions'));
  });
});
