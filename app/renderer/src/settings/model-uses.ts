import type { UseId } from '../../../main/src/shared/config/model-routing.js';

export interface UseInfo {
  id: UseId;
  group: 'Talking' | 'Creating an avatar' | 'Helpers' | 'Rooms' | 'Coding' | 'Memory';
  name: string;
  what: string;
  /** Kept in the config but not listed. */
  hidden?: boolean;
}

export const MODEL_USES: UseInfo[] = [
  { id: 'stt', group: 'Talking', name: 'Hearing', what: 'Turns what you say into text.' },
  {
    id: 'llm',
    group: 'Talking',
    name: 'Conversation',
    what: 'Writes the replies when you talk with an avatar, and decides on tool calls.',
  },
  {
    id: 'deep',
    group: 'Talking',
    name: 'Deep thought',
    what: 'Slow, careful thinking an avatar does on its own: agent-time thinks, reading, research. Not used while talking. It starts out on the same model as Conversation; pick a bigger one here. A model on the controller’s deep-llm backend leaves Conversation’s model free to answer you.',
  },
  { id: 'tts', group: 'Talking', name: 'Speaking', what: 'Reads the replies aloud.' },
  { id: 'motion', group: 'Talking', name: 'Moving', what: 'Body movement while the avatar talks.' },
  {
    id: 'search',
    group: 'Talking',
    name: 'Web search',
    what: 'The web_search tool the assistant can call.',
  },
  {
    id: 'image',
    group: 'Creating an avatar',
    name: 'Concept image',
    what: 'Draws the character from the description, repaints textures and makes backgrounds.',
  },
  {
    id: 'mesh',
    group: 'Creating an avatar',
    name: '3D model',
    what: 'Turns the approved image into a textured mesh. Rigging runs in Blender on this PC.',
  },
  {
    id: 'describe',
    group: 'Helpers',
    name: 'Describe the avatar',
    what: 'Looks at a screenshot of the avatar and writes a short character description that guides animation. Needs a model that reads images; it starts out on a small one that runs on this PC.',
  },
  // Nothing in the app makes or checks poses since the sidebar pose controls went (they come back
  // built on the motion service), so these routes stay in the config but are not shown.
  {
    id: 'posegen',
    group: 'Helpers',
    name: 'Make poses',
    what: 'Writes bone rotations for a pose from a text prompt.',
    hidden: true,
  },
  {
    id: 'posecheck',
    group: 'Helpers',
    name: 'Check poses',
    what: 'Looks at a rendered pose and says whether it matches the prompt. Needs a model that reads images.',
    hidden: true,
  },
  {
    id: 'clips',
    group: 'Helpers',
    name: 'Animation clips',
    what: 'Writes keyframe animation clips from a prompt when the motion service (ARDY) is not running or not picked for Moving. It starts out on the same model as Conversation.',
  },
  {
    id: 'idle',
    group: 'Rooms',
    name: 'Idle thoughts',
    what: 'Picks what the avatar does next on its own in a 3D room when nobody is talking. It is also the fallback for Quick decisions when Laya is off or not answering. It starts out on the same model as Conversation and has 15 s to answer, so keep it on a small, fast model.',
  },
  {
    id: 'decide',
    group: 'Helpers',
    name: 'Quick decisions',
    what: 'A small, fast decision model (Laya) that answers quick questions such as who a line is aimed at and which avatar wants to reply. When it is off or not answering, those checks use the Conversation model.',
  },
  {
    id: 'scenelayout',
    group: 'Rooms',
    name: 'Room layout',
    what: 'Writes the furniture list and layout when you describe a 3D room. It starts out on the same model as Conversation; a larger model gives better rooms.',
  },
  {
    id: 'coding',
    group: 'Coding',
    name: 'Coding model',
    what: 'The model the coding agent works with. The local one is Qwen3-Coder-Next: while a task runs, the app swaps Echo’s chat model out and this one in.',
  },
  {
    id: 'memory',
    group: 'Memory',
    name: 'Memory database',
    what: 'Where long-term memory is kept: every conversation, fact and summary. Picking an empty database copies everything there first; one that already holds memory is used as it is, nothing is merged.',
  },
  {
    id: 'memorymirror',
    group: 'Memory',
    name: 'Memory mirror',
    what: 'An optional second database, such as Supabase, that gets a copy of everything within a minute or so. Deletes are copied too.',
  },
];
