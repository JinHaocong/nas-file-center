from __future__ import annotations

from contextlib import asynccontextmanager
import math
from pathlib import Path
from typing import Any
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.openapi.utils import get_openapi
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from app.api.router import router as api_router
from app.api.database_maintenance import router as database_maintenance_router
from app.api.media_organizer import router as media_organizer_router
from app.api.album_organizer import router as album_organizer_router
from app.media_dedupe.router import router as media_dedupe_router
from app.api.rename_plan_results import router as rename_plan_results_router
from app.download_verification.router import router as download_verification_router
from app.download_verification.router_sources import router as download_verification_sources_router
from app.archive_recovery.router import router as archive_recovery_router
from app.api.quarantine_bulk import router as quarantine_bulk_router
from app.api.zspace_authorization import router as zspace_authorization_router
from app.auth.dependencies import get_current_user
from app.auth.rate_limiter import LoginRateLimiter
from app.auth.router import router as auth_router
from app.batch.zspace_authorization import ZSpaceAuthorization
from app.cloud_copy.router import router as cloud_copy_router
from app.cloud_files.router import router as cloud_files_router
from app.cloud_files.pikpak_jobs import PikPakJobs
from app.cloud_files.pikpak_routes import PikPakError, pikpak_error, router as pikpak_router
from app.config import Settings, get_settings
from app.exceptions import PlanStaleError
from app.quarantine.service_adapter import Gate6A2FileCenterService
from app.scheduler.router import router as scheduler_router
from app.workflows.errors import WorkflowError
from app.planning.dedupe_preview import DedupeError


def _sanitize_validation_errors(obj: Any) -> Any:
    if isinstance(obj, float):
        if not math.isfinite(obj):
            return str(obj)
        return obj
    if isinstance(obj, dict):
        return {k: _sanitize_validation_errors(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize_validation_errors(v) for v in obj]
    if isinstance(obj, (int, str, bool, type(None))):
        return obj
    return str(obj)



def _resolve_dist_file(dist_root: Path, relative: str) -> Path | None:
    """Return a file inside ``dist_root`` for ``relative``, or None.

    The SPA fallback serves built assets by path, so it must never follow
    ``..`` segments, absolute paths, or symlinks out of the dist directory.
    """
    if not relative or "\x00" in relative:
        return None
    try:
        root = dist_root.resolve(strict=True)
        candidate = (root / relative).resolve(strict=True)
    except (OSError, RuntimeError, ValueError):
        return None
    if candidate == root or not candidate.is_relative_to(root):
        return None
    if not candidate.is_file():
        return None
    return candidate

def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or get_settings()
    service = Gate6A2FileCenterService(settings)
    rate_limiter = LoginRateLimiter()
    zspace_authorization = ZSpaceAuthorization(settings)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        jobs = PikPakJobs(settings, service.SessionLocal)
        _app.state.pikpak_jobs = jobs
        if settings.pikpak_cli_binary:
            jobs.start()
        try:
            yield
        finally:
            jobs.close()
            zspace_authorization.close()

    # Disable default public docs/openapi URLs
    app = FastAPI(
        title="NAS File Center",
        version="2.0.34",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    app.state.service = service
    app.state.zspace_authorization = zspace_authorization
    app.add_exception_handler(PikPakError, pikpak_error)

    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(request: Request, exc: RequestValidationError):
        for err in exc.errors():
            ctx_err = err.get("ctx", {}).get("error")
            if isinstance(ctx_err, WorkflowError):
                return JSONResponse(status_code=ctx_err.status_code, content=ctx_err.to_dict())
            if isinstance(ctx_err, DedupeError):
                return JSONResponse(status_code=ctx_err.status_code, content=ctx_err.to_dict())
        sanitized = _sanitize_validation_errors(exc.errors())
        if "/dedupe-preview" in request.url.path:
            return JSONResponse(
                status_code=422,
                content={
                    "error": {
                        "code": "DEDUPE_INVALID_CONFIG",
                        "message": "Invalid dedupe request parameters",
                        "details": sanitized,
                    }
                },
            )
        return JSONResponse(status_code=422, content={"detail": sanitized})

    @app.exception_handler(DedupeError)
    async def dedupe_exception_handler(request: Request, exc: DedupeError):
        return JSONResponse(
            status_code=exc.status_code,
            content=exc.to_dict(),
        )

    @app.exception_handler(PlanStaleError)
    async def plan_stale_exception_handler(request: Request, exc: PlanStaleError):
        return JSONResponse(
            status_code=409,
            content={
                "error": {
                    "code": "PLAN_STALE",
                    "message": exc.message,
                    "details": {
                        "plan_id": exc.plan_id,
                        "stale_count": len(exc.stale_items),
                        "stale_items": exc.stale_items,
                    },
                }
            },
        )

    @app.exception_handler(WorkflowError)
    async def workflow_exception_handler(request: Request, exc: WorkflowError):
        return JSONResponse(
            status_code=exc.status_code,
            content=exc.to_dict(),
        )

    app.state.settings = settings
    app.state.rate_limiter = rate_limiter

    # Public Health Endpoint
    @app.get("/health")
    def health():
        return {
            "status": "ok",
            "allow_mutation": settings.allow_mutation,
            "allow_delete": settings.allow_delete,
            "protect_last_file": settings.protect_last_file,
        }

    # Protected OpenAPI Endpoint (zero CDN, pure authenticated OpenAPI JSON)
    @app.get("/openapi.json", include_in_schema=False, dependencies=[Depends(get_current_user)])
    async def get_open_api_endpoint():
        return JSONResponse(get_openapi(title=app.title, version=app.version, routes=app.routes))

    # Mount static assets if present
    static_dir = Path(__file__).resolve().parent / "static"
    if static_dir.exists():
        app.mount("/static", StaticFiles(directory=str(static_dir)), name="static")

    # Include Auth and API routers. Gate6-A static quarantine routes are
    # registered before the legacy /quarantine/{id} dynamic routes.
    app.include_router(auth_router)
    app.include_router(quarantine_bulk_router)
    app.include_router(scheduler_router)
    app.include_router(archive_recovery_router)
    app.include_router(download_verification_sources_router)
    app.include_router(download_verification_router)
    app.include_router(cloud_copy_router)
    app.include_router(cloud_files_router)
    app.include_router(pikpak_router)
    app.include_router(api_router)
    app.include_router(database_maintenance_router)
    app.include_router(media_organizer_router)
    app.include_router(album_organizer_router)
    app.include_router(media_dedupe_router)
    app.include_router(rename_plan_results_router)
    app.include_router(zspace_authorization_router)

    # React Frontend SPA Hosting (TASK-031-03)
    frontend_dist = Path(__file__).resolve().parent.parent / "frontend" / "dist"
    if not frontend_dist.exists():
        # Check inside app/static/dist or frontend/public
        frontend_dist = static_dir / "dist"

    frontend_public = Path(__file__).resolve().parent.parent / "frontend" / "public"

    # Explicit Favicon and Icon Endpoints with strict media types (Blocker 9)
    @app.api_route("/favicon.ico", methods=["GET", "HEAD"], include_in_schema=False)
    async def get_favicon_ico():
        for candidate in [frontend_dist / "favicon.ico", frontend_public / "favicon.ico"]:
            if candidate.is_file():
                return FileResponse(candidate, media_type="image/x-icon")
        raise HTTPException(status_code=404, detail="favicon.ico not found")

    @app.api_route("/favicon.svg", methods=["GET", "HEAD"], include_in_schema=False)
    async def get_favicon_svg():
        for candidate in [frontend_dist / "favicon.svg", frontend_public / "favicon.svg"]:
            if candidate.is_file():
                return FileResponse(candidate, media_type="image/svg+xml")
        raise HTTPException(status_code=404, detail="favicon.svg not found")

    @app.api_route("/apple-touch-icon.png", methods=["GET", "HEAD"], include_in_schema=False)
    async def get_apple_touch_icon():
        for candidate in [frontend_dist / "apple-touch-icon.png", frontend_public / "apple-touch-icon.png"]:
            if candidate.is_file():
                return FileResponse(candidate, media_type="image/png")
        raise HTTPException(status_code=404, detail="apple-touch-icon.png not found")

    if frontend_dist.exists():
        assets_dir = frontend_dist / "assets"
        if assets_dir.exists():
            app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

        @app.api_route("/", methods=["GET", "HEAD"])
        async def spa_root():
            index_file = frontend_dist / "index.html"
            if index_file.is_file():
                return FileResponse(index_file)
            raise HTTPException(status_code=404, detail="SPA index.html not found")

        @app.api_route("/{full_path:path}", methods=["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"])
        async def spa_fallback(request: Request, full_path: str):
            # Never swallow /api/, /health, /docs, /openapi.json, /redoc, /ui/
            if full_path.startswith("api/") or full_path == "api":
                return JSONResponse({"error": "Not Found", "detail": f"Endpoint /{full_path} not found"}, status_code=404)
            if full_path in ("health", "docs", "openapi.json", "redoc") or full_path == "ui" or full_path.startswith("ui/"):
                raise HTTPException(status_code=404, detail="Not Found")

            if request.method not in ("GET", "HEAD"):
                raise HTTPException(status_code=404, detail="Not Found")

            target_file = _resolve_dist_file(frontend_dist, full_path)
            if target_file is not None:
                return FileResponse(target_file)

            index_file = frontend_dist / "index.html"
            if index_file.is_file():
                return FileResponse(index_file)
            raise HTTPException(status_code=404, detail="Not Found")

    return app


app = create_app()
