# TheraTrack Setup Guide

## Prerequisites

- Python 3.9+
- Node.js 18+
- PostgreSQL database


## Backend Setup

1. Navigate to backend directory:
```bash
cd backend
```

2. Create virtual environment:
```bash
python -m venv venv
```

3. Activate virtual environment:
- Windows: `venv\Scripts\activate`
- Linux/Mac: `source venv/bin/activate`

4. Install dependencies:
```bash
pip install -r requirements.txt
```

5. Set environment variables:
Create a `.env` file in the `backend` directory:
```
DB_URL=postgresql://username:password@localhost/theratrack
SECRET_KEY=your-secret-key-minimum-32-characters-long

Create key in terminal:  python -c "import secrets; print(secrets.token_urlsafe(32))"
```

6. Create database:

**Windows (PowerShell):**
```powershell
# Option 1: If PostgreSQL bin is in PATH
createdb -U postgres theratrack

# Option 2: Using psql (most reliable on Windows)
psql -U postgres -c "CREATE DATABASE theratrack;"

# Option 3: If PostgreSQL is installed but not in PATH, use full path
# (Adjust path to your PostgreSQL installation)
& "C:\Program Files\PostgreSQL\15\bin\createdb.exe" -U postgres theratrack
& "C:\Program Files\PostgreSQL\15\bin\psql.exe" -U postgres -c "CREATE DATABASE theratrack;"
```

**Linux/Mac:**
```bash
createdb theratrack
# Or with specific user:
createdb -U postgres theratrack
```

**Alternative: Using pgAdmin (GUI):**
1. Open pgAdmin
2. Connect to your PostgreSQL server
3. Right-click "Databases" → "Create" → "Database"
4. Name it "theratrack" and click "Save"

7. Initialize database (creates tables and seeds reference data):
```bash
# Make sure you're still in the backend directory
python -m app.db.database
```

8. Start the backend server:
```bash
# IMPORTANT: Make sure you're in the backend directory!
# If you're in the root directory, run: cd backend
uvicorn app.main:app --reload
```

**Note:** The command must be run from the `backend` directory. If you get `ModuleNotFoundError: No module named 'app'`, you're in the wrong directory. Run `cd backend` first.

The API will be available at `http://localhost:8000`

## Frontend Setup

1. Navigate to frontend directory:
```bash
cd frontend
```

2. Install dependencies:
```bash
npm install
```

3. Set environment variables (optional):
Create a `.env` file in the `frontend` directory:
```
VITE_API_URL=http://localhost:8000
```

4. Start the development server:
```bash
npm run dev
```

The frontend will be available at `http://localhost:3000`

## First Steps

1. Register a new account at `http://localhost:3000/register`
2. Login with your credentials
3. Configure your education settings in "Ausbildung > Einstellungen"
4. Start tracking sessions and managing patients

## Project Structure

- `backend/app/api/` - API route handlers
- `backend/app/db/` - Database models and connection
- `backend/app/utils/` - Utility functions (tax calculator, encryption, caching)
- `frontend/src/pages/` - React page components
- `frontend/src/components/` - Reusable React components
- `frontend/src/services/` - API client services

## Features

- ✅ User authentication (register/login)
- ✅ Education progress tracking
- ✅ Session management
- ✅ Patient management with encryption
- ✅ Financial planning tools
- ✅ Tax calculations (German tax system)
- ✅ Session protocols with file uploads
- ✅ Dashboard with visualizations

## Notes

- Patient names are encrypted using a master password
- All financial calculations use German tax rules for 2025
- The application uses JWT tokens for authentication
- Database sessions are managed with SQLAlchemy ORM

