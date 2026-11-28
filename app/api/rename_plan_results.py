from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from app.auth.dependencies import get_current_user
from app.batch.rename_plan_results import RenameOutcome, get_rename_results, recheck_rename_selection
from app.exceptions import StateConflictError

router = APIRouter(prefix="/api/plans", tags=["rename-plan-results"], dependencies=[Depends(get_current_user)])
PlanId = Annotated[int, Path(ge=1, le=9223372036854775807)]
ItemId = Annotated[str, StringConstraints(strict=True, pattern=r"^[1-9][0-9]{0,18}$")]


class RenameSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")

    item_ids: list[ItemId] = Field(min_length=1, max_length=200)


@router.get("/{plan_id}/rename-results")
def rename_results(
    request: Request,
    plan_id: PlanId,
    response: Response,
    page: int = Query(default=1, ge=1, le=2147483647),
    page_size: int = Query(default=50, ge=1, le=200),
    outcome: RenameOutcome = "all",
):
    try:
        response.headers["Cache-Control"] = "private, no-store"
        return get_rename_results(request.app.state.service, plan_id, page, page_size, outcome)
    except KeyError as exc:
        raise HTTPException(404, "找不到重命名计划") from exc


@router.post("/{plan_id}/rename-results/recheck")
def recheck_rename_results(request: Request, plan_id: PlanId, payload: RenameSelection, response: Response):
    try:
        response.headers["Cache-Control"] = "private, no-store"
        return recheck_rename_selection(request.app.state.service, plan_id, payload.item_ids)
    except KeyError as exc:
        raise HTTPException(404, "找不到重命名计划") from exc
    except StateConflictError as exc:
        raise HTTPException(409, str(exc)) from exc
