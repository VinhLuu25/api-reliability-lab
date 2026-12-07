import { Router } from "express";
import type { Response } from "express";
import type { RunService } from "./runService.js";

function scenarioNotFound(res: Response) {
  res.status(404).json({
    error: { code: "SCENARIO_NOT_FOUND", message: "Scenario not found." },
  });
}

// Mounted at /api.
export function createRunRouter(service: RunService) {
  const router = Router();

  router.post("/scenarios/:id/runs", async (req, res, next) => {
    try {
      const run = await service.start(req.params.id);
      if (!run) {
        scenarioNotFound(res);
        return;
      }
      // 202: the run executes in the background; poll the Location.
      res
        .status(202)
        .location("/api/runs/" + run.id)
        .json({ data: run });
    } catch (error) {
      next(error);
    }
  });

  router.get("/scenarios/:id/runs", async (req, res, next) => {
    try {
      const runs = await service.listForScenario(req.params.id);
      if (!runs) {
        scenarioNotFound(res);
        return;
      }
      res.json({ data: runs });
    } catch (error) {
      next(error);
    }
  });

  router.get("/runs/:id", async (req, res, next) => {
    try {
      const run = await service.get(req.params.id);
      if (!run) {
        res.status(404).json({
          error: { code: "RUN_NOT_FOUND", message: "Run not found." },
        });
        return;
      }
      res.json({ data: run });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
