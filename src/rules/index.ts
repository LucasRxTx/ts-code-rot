import type { Rule, RuleMeta } from '../types.ts';
import { commentedOutCode, placeholderCode, todoComment } from './comments.ts';
import { duplicateCode, type ProjectRule } from './duplication.ts';
import { complexity, functionLength, maxNestingRule, maxParams } from './functions.ts';
import { consoleStatement, debuggerStatement, emptyCatch, fileLength, nestedTernary, unreachableCode } from './misc.ts';
import { hollowTest } from './tests.ts';
import { noExplicitAny, nonNullAssertion, tsSuppression, unsafeCast } from './type-safety.ts';
import { unusedCode } from './unused.ts';

export const fileRules: Rule[] = [
  placeholderCode,
  emptyCatch,
  debuggerStatement,
  hollowTest,
  tsSuppression,
  unsafeCast,
  noExplicitAny,
  complexity,
  maxNestingRule,
  functionLength,
  maxParams,
  fileLength,
  unreachableCode,
  nestedTernary,
  commentedOutCode,
  todoComment,
  consoleStatement,
  nonNullAssertion,
];

export const projectRules: ProjectRule[] = [duplicateCode, unusedCode];

export const allRuleMeta: RuleMeta[] = [...fileRules.map((r) => r.meta), ...projectRules.map((r) => r.meta)];

export const ruleMetaById: Map<string, RuleMeta> = new Map(allRuleMeta.map((m) => [m.id, m]));

export type { ProjectFile, ProjectRule } from './duplication.ts';
