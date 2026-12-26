import pytest
from unittest.mock import patch, MagicMock, AsyncMock
from fastapi.testclient import TestClient
from fastapi import FastAPI, Request
from httpx import AsyncClient

import app.api.dependencies as deps
from app.api import ai_completion

@pytest.fixture
def client(db, user, monkeypatch):
    from contextlib import contextmanager
    @contextmanager
    def session():
        yield db

    monkeypatch.setattr("app.db.connection.get_db_session", session)
    
    app = FastAPI()
    app.include_router(ai_completion.router, prefix="/api/ai")
    app.dependency_overrides[deps.get_db] = lambda: db
    app.dependency_overrides[deps.get_current_user] = lambda: user
    from app.services.llm_usage import usage_guard
    app.dependency_overrides[usage_guard] = lambda: None
    return TestClient(app)

@pytest.fixture
def mock_provider_configs(monkeypatch):
    monkeypatch.setattr(ai_completion, "get_azure_config", lambda: {"endpoint": "https://az", "deployment": "gpt-az", "api_key": "k", "api_version": "v1"})
    monkeypatch.setattr(ai_completion, "get_google_config", lambda: {"api_key": "k"})

# --- Utility Tests ---
def test_get_provider_headers():
    req = Request({"type": "http", "headers": [(b"x-ai-provider", b"azure")]})
    assert ai_completion.get_provider(req) == "azure"
    
    req = Request({"type": "http", "headers": [(b"x-ai-provider", b"anthropic")]})
    assert ai_completion.get_provider(req) == "anthropic"
    
    req = Request({"type": "http", "headers": []})
    assert ai_completion.get_provider(req) == "local"

def test_get_reasoning():
    req = Request({"type": "http", "headers": [(b"x-ai-reasoning", b"true")]})
    assert ai_completion.get_reasoning(req) is True

def test_number_protocol_blocks():
    html = "<p>Block 1</p><p>Block 2</p>"
    numbered, blocks = ai_completion.number_protocol_blocks(html)
    assert "[BLOCK-1]" in numbered
    assert "[BLOCK-2]" in numbered
    assert len(blocks) == 2
    assert blocks[0] == "<p>Block 1</p>"

def test_apply_block_edits():
    blocks = ["<p>One</p>", "<p>Two</p>"]
    edits = [{"block": 1, "operation": "replace", "html": "<p>Uno</p>"}]
    res = ai_completion.apply_block_edits(blocks, edits)
    assert res == "<p>Uno</p>\n<p>Two</p>"
    
    # insert
    edits = [{"block": 1, "operation": "insert_after", "html": "<p>New</p>"}]
    res = ai_completion.apply_block_edits(blocks, edits)
    assert res == "<p>One</p>\n<p>New</p>\n<p>Two</p>"
    
    # delete
    edits = [{"block": 1, "operation": "delete"}]
    res = ai_completion.apply_block_edits(blocks, edits)
    assert res == "<p>Two</p>"

def test_parse_protocol_edit_response():
    resp = "Summary---HTML---<p>HTML</p>"
    s, h, m = ai_completion._parse_protocol_edit_response(resp)
    assert s == "Summary"
    assert h == "<p>HTML</p>"
    assert m == ""

    # conversational response
    resp = "I cannot edit this."
    s, h, m = ai_completion._parse_protocol_edit_response(resp)
    assert s == ""
    assert h == ""
    assert m == "I cannot edit this."
    
    # without separator but with html block
    resp = "Here is the edit:\n<p>HTML</p>"
    s, h, m = ai_completion._parse_protocol_edit_response(resp)
    assert s == "Here is the edit:"
    assert h == "<p>HTML</p>"
    assert m == ""

# --- Endpoint Tests ---

@patch("httpx.AsyncClient.post", new_callable=AsyncMock)
def test_generate_protocol_google(mock_post, client, mock_provider_configs):
    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = {"choices": [{"message": {"content": "Generated"}}]}
    mock_post.return_value = mock_response
    
    res = client.post("/api/ai/generate-protocol", json={"transcript": "test transcript"}, headers={"X-AI-Provider": "google"})
    assert res.status_code == 200
    assert res.json()["protocol"] == "Generated"

@patch("httpx.AsyncClient.post", new_callable=AsyncMock)
def test_generate_protocol_azure(mock_post, client, mock_provider_configs):
    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = {"choices": [{"message": {"content": "Generated Azure"}}]}
    mock_post.return_value = mock_response
    
    res = client.post("/api/ai/generate-protocol", json={"transcript": "test transcript"}, headers={"X-AI-Provider": "azure"})
    assert res.status_code == 200
    assert res.json()["protocol"] == "Generated Azure"

@patch("app.api.ai_completion.generation.get_google_config", return_value=None)
def test_generate_protocol_google_unconfigured(mock_config, client):
    res = client.post("/api/ai/generate-protocol", json={"transcript": "test transcript"}, headers={"X-AI-Provider": "google"})
    assert res.status_code == 503
    assert "nicht konfiguriert" in res.json()["detail"]

@patch("httpx.AsyncClient.post", new_callable=AsyncMock)
def test_generate_protocol_http_error(mock_post, client, mock_provider_configs):
    mock_post.return_value.status_code = 500
    mock_post.return_value.text = "Internal Server Error"
    
    res = client.post("/api/ai/generate-protocol", json={"transcript": "test transcript"}, headers={"X-AI-Provider": "google"})
    assert res.status_code == 503
    assert "nicht erreichbar" in res.json()["detail"]

def test_complete_text_short(client):
    res = client.post("/api/ai/complete", json={"text": "short"}, headers={"X-AI-Provider": "google"})
    assert res.status_code == 200
    assert res.json()["suggestion"] == ""

@patch("httpx.AsyncClient.post", new_callable=AsyncMock)
def test_complete_text_google(mock_post, client, mock_provider_configs):
    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = {"choices": [{"message": {"content": "completed text"}}]}
    mock_post.return_value = mock_response
    
    res = client.post("/api/ai/complete", json={"text": "this is a long enough text"}, headers={"X-AI-Provider": "google"})
    assert res.status_code == 200
    assert res.json()["suggestion"] == "completed text"

@patch("httpx.AsyncClient.post", new_callable=AsyncMock)
def test_complete_text_azure(mock_post, client, mock_provider_configs):
    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = {"choices": [{"message": {"content": "completed az"}}]}
    mock_post.return_value = mock_response
    
    res = client.post("/api/ai/complete", json={"text": "this is a long enough text"}, headers={"X-AI-Provider": "azure"})
    assert res.status_code == 200
    assert res.json()["suggestion"] == "completed az"

@patch("app.api.ai_completion.editing._document_edit_tool_loop", new_callable=AsyncMock)
def test_protocol_edit(mock_loop, client, mock_provider_configs):
    mock_loop.return_value = ("No edit---HTML---", None)
    
    res = client.post("/api/ai/protocol-edit", json={
        "instruction": "test instruction",
        "protocol_html": "<p>old content</p>"
    }, headers={"X-AI-Provider": "azure"})
    
    assert res.status_code == 200
    assert "No edit" in res.json()["summary"]
    
@patch("app.api.ai_completion.editing._document_edit_tool_loop", new_callable=AsyncMock)
def test_bericht_edit(mock_loop, client, mock_provider_configs):
    mock_loop.return_value = ("Summary---HTML---<p>new</p>", None)
    
    res = client.post("/api/ai/bericht-edit", json={
        "instruction": "test instruction",
        "document_html": "<p>old</p>",
        "doc_type": "Gutachten"
    }, headers={"X-AI-Provider": "azure"})
    
    assert res.status_code == 200
    assert res.json()["updated_html"] == "<p>new</p>"
    assert res.json()["summary"] == "Summary"

@patch("httpx.AsyncClient.post", new_callable=AsyncMock)
def test_chat_endpoint(mock_post, client, mock_provider_configs):
    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = {"choices": [{"message": {"content": "chat reply"}}]}
    mock_post.return_value = mock_response
    
    res = client.post("/api/ai/chat", json={"message": "hello"}, headers={"X-AI-Provider": "azure"})
    assert res.status_code == 200
    assert res.json()["response"] == "chat reply"

@patch("httpx.AsyncClient.post", new_callable=AsyncMock)
def test_inline_suggest(mock_post, client, mock_provider_configs):
    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = {"choices": [{"message": {"content": "suggestion"}}]}
    mock_post.return_value = mock_response
    
    res = client.post("/api/ai/inline-suggest", json={"context": "some content"}, headers={"X-AI-Provider": "azure"})
    assert res.status_code == 200
    assert res.json()["suggestion"] == "suggestion"

@patch("app.api.ai_completion.chat._azure_assistant_step", new_callable=AsyncMock)
def test_assistant_endpoint(mock_step, client, mock_provider_configs):
    mock_step.return_value = {"role": "assistant", "content": "done"}
    
    res = client.post("/api/ai/assistant", json={"message": "hello"}, headers={"X-AI-Provider": "azure"})
    assert res.status_code == 200
    assert res.json()["response"] == "done"

@patch("app.api.ai_completion.chat._google_assistant_step", new_callable=AsyncMock)
def test_assistant_endpoint_google(mock_step, client, mock_provider_configs):
    mock_step.return_value = {"role": "assistant", "content": "done-g"}
    
    res = client.post("/api/ai/assistant", json={"message": "hello"}, headers={"X-AI-Provider": "google"})
    assert res.status_code == 200
    assert res.json()["response"] == "done-g"
