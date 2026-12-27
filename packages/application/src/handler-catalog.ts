import { handlerDescriptors } from '@relay/contracts';
import type { HandlerCatalog } from '@relay/domain';

export const handlerCatalog: HandlerCatalog = {
  find: (type, version) =>
    handlerDescriptors.find(
      (descriptor) => descriptor.type === type && descriptor.version === version,
    ),
};
