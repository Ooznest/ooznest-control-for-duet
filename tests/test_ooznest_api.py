import importlib.util
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("ooznest_api", Path(__file__).resolve().parents[1] / "docs/examples/ooznest_api.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class PythonAPITest(unittest.TestCase):
    def test_waits_for_completed_not_idle_or_progress(self):
        api = Mock()
        api.call.side_effect = [{"id": 3, "state": "running", "machineStatus": "Idle"}, {"id": 3, "state": "completed"}]
        with patch.object(module.time, "sleep"), patch("builtins.print"):
            self.assertEqual(module.wait_for_job(api, 3)["state"], "completed")
        self.assertEqual(api.call.call_count, 2)

    def test_failed_stopped_and_changed_jobs_are_not_success(self):
        for status in [{"id": 3, "state": "failed", "error": "error:20"}, {"id": 3, "state": "stopped"}, {"id": 4, "state": "completed"}]:
            api = Mock()
            api.call.return_value = status
            with patch("builtins.print"), self.assertRaises(RuntimeError):
                module.wait_for_job(api, 3)
            api.call.assert_called_once_with("job_status")

    def test_timeout_requests_pause_for_only_the_started_job(self):
        api = Mock()
        with patch("builtins.print"), self.assertRaises(TimeoutError):
            module.wait_for_job(api, 3, timeout=0)
        api.call.assert_called_once_with("job_pause", jobId=3)

    def test_network_error_never_retries_start_or_resume(self):
        api = Mock()
        api.call.side_effect = OSError("connection lost")
        with self.assertRaises(OSError):
            module.wait_for_job(api, 3)
        api.call.assert_called_once_with("job_status")


if __name__ == "__main__":
    unittest.main()
