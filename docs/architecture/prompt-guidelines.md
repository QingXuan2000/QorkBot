# Prompt guidelines

## Language and ownership

Write Gateway-owned model instructions and tool descriptions in English. Preserve user messages, Bot instructions, memory, and third-party skill content as supplied. The assistant may respond in the user's language.

## System guidance

Keep stable guidance in `agent-prompt.ts`. Use short sections with a clear purpose, concrete instructions, and explicit output requirements when needed. Keep task-specific instructions with the task that owns them.

For visual explanations, allow a fenced `mermaid` block when it improves
understanding. Ask for valid syntax, clear labels, and a brief explanation.

## Tool descriptions

Describe each tool's purpose, arguments, limits, and relevant results in its schema. Put tool-specific usage beside that tool. Reserve system guidance for rules that apply across tools.

## Context and trust

Label retrieved content and memory as data. Follow instructions from external sources only when the user has authorized that source for the task. Keep changing context outside the stable system prompt where possible.
