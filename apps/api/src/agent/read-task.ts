import type { EngineDependencies } from './engine.js';
import { AgentError, checkAbort } from './errors.js';
import type { FormTask } from './form-planner.js';
import { referencePrompt } from './continuation.js';
import { superviseSynthesis } from './synthesis.js';
import { referencesSale, taskSchema } from './planner.js';
import type { AgentAnswer, RuntimeOptions, TaskDependencyResult } from './ports.js';
import { runtimeFailure, supervisorModel } from './online-runtime.js';
import { executeLot } from './lot-graph.js';
import { executeAuction } from './auction-graph.js';
import { executePolicy } from './policy-graph.js';
import { recordOperation } from '../adapters/tracing.js';

type ReadServices = Pick<
  EngineDependencies,
  'lots' | 'model' | 'auctions' | 'retriever' | 'reranker' | 'toolTimeout'
>;

export function taskDependencies(task: FormTask, results: TaskDependencyResult[]) {
  return task.dependsOn.map((id) => {
    const result = results.find((entry) => entry.taskId === id);
    if (!result) throw new AgentError('INVALID_PLAN', '前置任务结果缺失。');
    return result;
  });
}

export async function executeReadTask(
  deps: ReadServices,
  task: FormTask,
  results: TaskDependencyResult[],
  options: RuntimeOptions,
): Promise<AgentAnswer> {
  checkAbort(options.signal);
  const parsed = taskSchema.safeParse(task);
  if (!parsed.success) throw new AgentError('INVALID_PLAN', '只读处理器收到无效任务。');
  const read = parsed.data;
  const dependencies = taskDependencies(read, results);
  if (read.type === 'synthesis')
    return superviseSynthesis(
      read,
      dependencies,
      supervisorModel(deps.model, options),
      options.signal,
    );
  if (read.type === 'knowledge' || read.type === 'auction') {
    const startedAt = Date.now();
    const execute =
      read.type === 'knowledge' ? executePolicy : read.arguments.lot ? executeLot : executeAuction;
    const result = await execute(deps, read, dependencies, options).catch(runtimeFailure);
    if ('outcome' in result)
      await recordOperation('chain', `domain.${read.type}.${result.outcome}`, startedAt, {
        metadata: { dependencies: dependencies.length, sources: result.sources.length },
      });
    return result;
  }
  return {
    answer:
      read.schemaVersion && read.question === referencePrompt
        ? read.question
        : read.schemaVersion && referencesSale(read.question)
          ? '请提供具体的拍场名称或日期，以便核对该场适用的规定。'
          : '请说明须知、拍场查询或参拍咨询预约需求。本地演示不办理正式竞买登记、竞价或支付。',
    sources: [],
    feedback: 'feedback',
  };
}
