import { greeting } from './greeting.js';

export const interfaceVersion = 'biomancy.component/v1';

type CatalogInput = { sku: string };
type ComponentContext = {
  call: (component: string, input: unknown) => Promise<unknown>;
};

export default async function catalog(input: CatalogInput, context: ComponentContext) {
  const inventory = await context.call('inventory', { sku: input.sku });
  return { message: greeting(), inventory };
}
