"""PikPak user codes are displayed only on administrator-only, non-cacheable responses."""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field

from app.auth.dependencies import require_admin_user
from app.cloud_files.pikpak_cli import PikPakCLI, PikPakError
from app.cloud_files.pikpak_policy import PikLimits


def pikpak_error(request: Request, exc: PikPakError):
    status = {
        "PIKPAK_NOT_FOUND": 404,
        "PIKPAK_NETWORK": 502,
        "PIKPAK_TIMEOUT": 502,
        "PIKPAK_CONFIG": 503,
        "PIKPAK_STORAGE": 503,
        "PIKPAK_READ_ONLY": 403,
        "PIKPAK_INVALID_RESPONSE": 502,
    }.get(exc.code, 409)
    return JSONResponse(
        status_code=status,
        headers={"Cache-Control": "no-store"},
        content={"error": {"code": exc.code, "message": str(exc)}},
    )


class AuthorizationRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def handle(request: Request):
            try:
                response = await handler(request)
            except RequestValidationError:
                raise HTTPException(422, "授权参数格式不正确。", headers={"Cache-Control": "no-store"}) from None
            except OSError:
                raise PikPakError("PIKPAK_STORAGE", "无法访问 PikPak 授权目录。") from None
            response.headers["Cache-Control"] = "no-store"
            return response

        return handle


router = APIRouter(
    prefix="/api/cloud-files/pikpak", tags=["cloud-files"], dependencies=[Depends(require_admin_user)]
)
authorization = APIRouter(prefix="/authorization", route_class=AuthorizationRoute)


def require_pikpak(request: Request):
    settings = request.app.state.settings
    if not settings.pikpak_cli_binary:
        raise PikPakError("PIKPAK_CONFIG", "尚未配置 PikPak 官方 CLI。")
    return PikPakCLI(settings)


Code = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]


class Flow(BaseModel):
    model_config = ConfigDict(extra="forbid")
    flow_id: Code


class Connection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    connection_id: Code


@authorization.get("")
def status(request: Request):
    return require_pikpak(request).status()


@authorization.post("/start")
def start(request: Request):
    return require_pikpak(request).begin()


@authorization.post("/poll")
def poll(request: Request, payload: Flow):
    return require_pikpak(request).poll(payload.flow_id)


@authorization.post("/cancel")
def cancel(request: Request, payload: Flow):
    return require_pikpak(request).cancel_auth(payload.flow_id)


@authorization.post("/disconnect")
def disconnect(request: Request, payload: Connection):
    require_pikpak(request)
    return request.app.state.pikpak_jobs.disconnect(payload.connection_id)


router.include_router(authorization)


@router.get("/limits", response_model=PikLimits)
def limits(request: Request):
    require_pikpak(request)
    return request.app.state.pikpak_jobs.policy.limits()


@router.put("/limits", response_model=PikLimits)
def save_limits(request: Request, payload: PikLimits):
    require_pikpak(request)
    jobs = request.app.state.pikpak_jobs
    saved = jobs.policy.save(payload)
    jobs.wake.set()
    return saved
