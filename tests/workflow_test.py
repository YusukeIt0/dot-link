import unittest


class ProductCIValidation(unittest.TestCase):
    def test_product_workflow_ownership(self):
        import yaml
        from pathlib import Path
        ci = yaml.safe_load(Path('.github/workflows/ci.yml').read_text())
        events = ci.get('on', ci.get(True))
        self.assertEqual(events['push']['branches'], ['main'])
        self.assertEqual(events['pull_request']['types'], ['opened', 'synchronize', 'reopened'])
        self.assertEqual(ci['jobs']['test']['runs-on'], "${{ needs.workflow-lint.outputs.runner || 'macos-15' }}")
        self.assertEqual(ci['jobs']['test']['needs'], 'workflow-lint')
        self.assertEqual(ci['jobs']['test']['if'], "${{ !cancelled() }}")
        self.assertNotIn('ready_for_review', events['pull_request']['types'])
        self.assertIn('CI v2', ci['run-name'])
        for name in ['workflow-lint', 'test']:
            self.assertEqual(ci['jobs'][name].get('name', name), name)
            checkout = next(s for s in ci['jobs'][name]['steps'] if s.get('uses', '').startswith('actions/checkout@'))
            self.assertEqual(checkout['with']['ref'], '${{ github.event.pull_request.head.sha || github.sha }}')
        self.assertNotIn('if', ci['jobs']['workflow-lint'])
        self.assertTrue(ci['concurrency']['cancel-in-progress'])
        self.assertIn('github.run_attempt > 1', ci['concurrency']['group'])
        self.assertFalse(Path('.github/workflows/branch-ci.yml').exists(), 'Branch validation is retired (#370); PR/main Tests own validation')
        self.assertEqual(ci['jobs']['test']['steps'][-1]['run'], 'node scripts/run-ci-plan.mjs "$CI_BASE" "$CI_HEAD"')
        self.assertEqual(ci['jobs']['workflow-lint']['steps'][-1]['run'], 'node scripts/ci-plan.mjs --event')
        for workflow, preflight, test_job in [(ci, 'workflow-lint', 'test')]:
            steps = workflow['jobs'][test_job]['steps']
            full = next(s for s in steps if s.get('name') == 'Run full product validation')
            reused = next(s for s in steps if s.get('name') == 'Run bounded or reused validation')
            self.assertIn(f"needs.{preflight}.outputs.product == 'true'", full['if'])
            self.assertIn(f"needs.{preflight}.outputs.reuse == ''", full['if'])
            self.assertNotIn('CI_REUSE_RUN', full['env'])
            self.assertIn(f"needs.{preflight}.outputs.reuse != ''", reused['if'])
            self.assertEqual(reused['env']['CI_REUSE_RUN'], '${{ needs.' + preflight + '.outputs.reuse }}')
            self.assertEqual(full['run'], 'node scripts/run-ci-plan.mjs "$CI_BASE" "$CI_HEAD"')
            self.assertEqual(workflow['permissions']['actions'], 'read')


if __name__ == "__main__":
    unittest.main()
