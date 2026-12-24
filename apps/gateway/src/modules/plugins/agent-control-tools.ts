import { z } from 'zod';
import type { PluginTool } from './tool-registry.js';

const todoSchema = z.strictObject({
  items: z.array(z.strictObject({
    text: z.string().trim().min(1).max(1000),
    status: z.enum(['pending', 'in_progress', 'completed']),
  })).max(100),
});
const questionSchema = z.strictObject({
  question: z.string().trim().min(1).max(2000),
  options: z.array(z.string().trim().min(1).max(500)).min(1).max(20).optional(),
});
const taskSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(16000).describe('A self-contained task prompt in English.'),
  tools: z.array(z.string().min(1).max(128)).max(64).optional(),
  permissions: z.record(z.string().min(1).max(128), z.boolean()).refine(value => Object.keys(value).length <= 64)
    .optional().describe('Enable or disable individual child tools. Only tools available to the parent can be used; parent approval rules still apply. Task delegation is forbidden.'),
}).refine(value => value.tools !== undefined || value.permissions !== undefined);

export function agentControlTools(): PluginTool[] {
  return [
    {
      risk: 'policy',
      descriptor: { name: 'task', description: 'Delegate a bounded task to a child agent. Use permissions to enable or disable individual tools for this child; the parent permissions and approval rules remain the upper bound. Children cannot delegate.',
        parameters: z.toJSONSchema(taskSchema) as Record<string, unknown> },
      validate: args => taskSchema.safeParse(args).success,
      async execute() { throw new Error('task_requires_agent_loop'); },
    },
    {
      risk: 'read',
      descriptor: {
        name: 'todo', description: 'Replace the task progress list for this Run.',
        parameters: z.toJSONSchema(todoSchema) as Record<string, unknown>,
      },
      validate: args => todoSchema.safeParse(args).success,
      async execute(args) { return { ok: true, items: todoSchema.parse(args).items }; },
    },
    {
      descriptor: {
        name: 'ask_user', description: 'Ask the user a question and wait for their answer.',
        parameters: z.toJSONSchema(questionSchema) as Record<string, unknown>,
      },
      validate: args => questionSchema.safeParse(args).success,
      async execute() { throw new Error('question_requires_user_answer'); },
    },
  ];
}
