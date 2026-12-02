import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { buildWorkflowPromptInputs } from '../../workflowInputs';

export const node = (type: string, values: unknown[]): WorkflowNode => ({ id: 1, type, inputs: [], outputs: [], widgets_values: values, properties: {}, pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0 });
export const workflow = (n: WorkflowNode): Workflow => ({ nodes: [n], links: [], groups: [], config: {}, version: 0.4, last_node_id: 1, last_link_id: 0 });
export const types = (name: string, required: Record<string, unknown>) => ({ [name]: { name, input: { required }, output: [], output_name: [], display_name: name, description: '', category: '', python_module: '' } }) as NodeTypes;
export const inputs = (n: WorkflowNode, t: NodeTypes) => buildWorkflowPromptInputs(workflow(n), t, n, n.type, new Set([1]), null);
