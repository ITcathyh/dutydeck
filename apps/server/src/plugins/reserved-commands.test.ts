import { expect, it } from 'vitest';
import { larkCommandRegistry } from '../lark/commands/commands.js';
import { larkBuiltinCommandNames } from './reserved-commands.js';

it('插件保留命令名与飞书内置命令表一致', () => {
  expect(larkBuiltinCommandNames).toEqual(larkCommandRegistry.flatMap(command => [command.name, ...(command.aliases ?? [])]));
});
