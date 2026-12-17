const stackModule = process.env.BIOMANCY_STACK_MODULE;
if (!stackModule) throw new Error('Biomancy stack module is unavailable');
const { createProgramStack } = await import(stackModule);

export default await createProgramStack({
  name: 'biomancy-journey',
  programRevision: 'fixture-v1',
  components: {
    catalog: 'src/catalog.ts',
    inventory: 'src/inventory.ts',
  },
});
