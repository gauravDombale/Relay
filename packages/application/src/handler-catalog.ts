import { handlerDescriptors } from '@relay/contracts';
import type { HandlerCatalog } from '@relay/domain';

export const isTaskType = (type: string): boolean =>
  handlerDescriptors.some((descriptor) => descriptor.type === type);

/** Every task type and version that a definition may use. */
export const taskTypes = handlerDescriptors;

export const handlerCatalog: HandlerCatalog = {
  find: (type, version) =>
    handlerDescriptors.find(
      (descriptor) => descriptor.type === type && descriptor.version === version,
    ),
};
