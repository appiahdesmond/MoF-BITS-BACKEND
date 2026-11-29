import { Router } from "express";
import { protectRoutes } from "../middleware/routesProtect.js";
import { MODULE_KEYS, listSubmissions, trackSubmission, versionHistory, versionSnapshot } from "../services/submissions.service.js";

// My Submissions (read-only). Each module's page access, view permission and DAD scope are
// checked in the service, for the register and for every tracker request (including direct ids).
const router = Router();
router.use(protectRoutes);

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error.statusCode && error.statusCode < 500) return res.status(error.statusCode).json({ message: error.message });
    next(error);
  }
};

router.get("/", wrap(async (req, res) => res.json(await listSubmissions(req.user))));
router.get(
  "/:module/:id/tracker",
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!MODULE_KEYS.includes(req.params.module) || !Number.isInteger(id)) return res.status(404).json({ message: "Submission not found" });
    res.json(await trackSubmission(req.user, req.params.module, id));
  }),
);

router.get(
  "/:module/:id/versions",
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!MODULE_KEYS.includes(req.params.module) || !Number.isInteger(id)) return res.status(404).json({ message: "Submission not found" });
    res.json(await versionHistory(req.user, req.params.module, id));
  }),
);
router.get(
  "/:module/:id/versions/:versionId",
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const versionId = Number(req.params.versionId);
    if (!MODULE_KEYS.includes(req.params.module) || !Number.isInteger(id) || !Number.isInteger(versionId)) return res.status(404).json({ message: "Version not found" });
    res.json(await versionSnapshot(req.user, req.params.module, id, versionId));
  }),
);

export default router;
