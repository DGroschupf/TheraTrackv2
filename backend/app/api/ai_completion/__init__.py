from fastapi import APIRouter

from .core import router as core_router
from .generation import router as generation_router
from .editing import router as editing_router
from .chat import router as chat_router
from .utilities import router as utilities_router

from .core import (
    get_azure_config,
    get_google_config,
    get_available_azure_deployments,
    get_provider,
    get_reasoning,
    get_local_model,
    get_anthropic_model,
    _skip_temperature,
)
from .editing import (
    number_protocol_blocks,
    apply_block_edits,
    _parse_protocol_edit_response,
    _document_edit_tool_loop,
)
from .chat import (
    _azure_assistant_step,
    _google_assistant_step
)
from .utilities import _dispatch_text

router = APIRouter()
router.include_router(core_router)
router.include_router(generation_router)
router.include_router(editing_router)
router.include_router(chat_router)
router.include_router(utilities_router)
