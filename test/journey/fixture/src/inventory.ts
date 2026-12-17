export const interfaceVersion = 'biomancy.component/v1';

type InventoryInput = { sku: string };

export default async function inventory(input: InventoryInput, _context: unknown) {
  return { sku: input.sku, available: 7 };
}
