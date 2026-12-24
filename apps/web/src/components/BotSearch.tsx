import { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import type { Bot } from '../types';
import { BotAvatar } from './BotAvatar';

interface BotSearchProps {
  value: string;
  onChange: (value: string) => void;
  bots: Bot[];
  onSelect: (id: string) => void;
}

export function BotSearch({ value, onChange, bots, onSelect }: BotSearchProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const results = useMemo(() => {
    const query = value.trim().toLocaleLowerCase('zh-CN');
    if (!query) return [];
    const rank = (bot: Bot) => {
      const name = bot.name.trim().toLocaleLowerCase('zh-CN');
      if (name === query) return 0;
      if (name.startsWith(query)) return 1;
      if (name.includes(query)) return 2;
      if ([bot.id, bot.model].some((text) => text.toLocaleLowerCase('zh-CN').includes(query))) return 3;
      return 4;
    };
    return bots
      .map((bot) => ({ bot, rank: rank(bot) }))
      .filter((result) => result.rank < 4)
      .sort((a, b) => a.rank - b.rank)
      .map((result) => result.bot);
  }, [bots, value]);
  const showResults = open && value.trim().length > 0;

  const select = (bot: Bot) => {
    onSelect(bot.id);
    onChange('');
    setOpen(false);
    inputRef.current?.blur();
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div
      className="bot-search"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <label className="topbar-search">
        <Search size={15} aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={showResults}
          aria-controls={showResults ? 'bot-search-results' : undefined}
          aria-activedescendant={showResults && results[activeIndex] ? `bot-search-result-${activeIndex}` : undefined}
          value={value}
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            onChange(event.target.value);
            setActiveIndex(0);
            setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              setOpen(false);
            } else if (showResults && results.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault();
              setActiveIndex((index) => (index + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
            } else if (event.key === 'Enter' && showResults && results[activeIndex]) {
              event.preventDefault();
              select(results[activeIndex]);
            }
          }}
          placeholder="搜索 Bot"
          aria-label="搜索 Bot"
        />
      </label>
      {showResults ? (
        <div className="g2-search-frame">
        <div className="bot-search-popup" id="bot-search-results" role="listbox" aria-label="Bot 搜索结果">
          {results.length ? results.map((bot, index) => (
            <button
              key={bot.id}
              id={`bot-search-result-${index}`}
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              tabIndex={-1}
              className="bot-search-result"
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => select(bot)}
            >
              <BotAvatar bot={bot} size="xs" />
              <span className="bot-search-name">{bot.name}</span>
              <small>{bot.model}</small>
            </button>
          )) : <p className="bot-search-empty" role="status">没有匹配的 Bot</p>}
        </div>
        </div>
      ) : null}
    </div>
  );
}
