import { readFileSync } from 'fs';
import { rebaseRecipe } from '../../src/rebase-recipe.js';

const RECIPE = JSON.parse(readFileSync(new URL('../../sites/yeshid/tasks/01-user-add.payload.json', import.meta.url), 'utf8'));

describe('rebaseRecipe points a recipe at a copy of the app', () => {
  const copy = rebaseRecipe(RECIPE, ['https://app.yeshid.com'], 'http://localhost:4317');
  const text = JSON.stringify(copy);

  it('leaves no trace of the live host', () => {
    expect(text).not.toContain('app.yeshid.com');
    expect(text).not.toContain('app\\\\.yeshid\\\\.com');
  });

  it('rewrites absolute navigate URLs and the base_url default', () => {
    expect(copy.chain.find((s: any) => s.stepId === 'h0').url).toBe('http://localhost:4317/organization/people');
    expect(copy.params.base_url).toBe('http://localhost:4317');
  });

  it("rewrites the state graph's host pattern so 'authenticated' holds on the copy", () => {
    const sig = copy.stateGraph.nodes.authenticated.signals[0];
    expect(new RegExp(sig.pattern).test('http://localhost:4317/organization/people')).toBe(true);
    expect(new RegExp(sig.pattern).test('https://app.yeshid.com/organization/people')).toBe(false);
  });

  it('changes nothing else', () => {
    const back = rebaseRecipe(copy, ['http://localhost:4317'], 'https://app.yeshid.com');
    expect(back).toEqual(RECIPE);
  });

  it('does not touch the input', () => {
    expect(JSON.stringify(RECIPE)).toContain('app.yeshid.com');
  });
});
