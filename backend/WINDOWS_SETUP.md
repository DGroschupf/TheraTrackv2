# Windows Setup Guide for TheraTrack

## Creating the Database on Windows

Since `createdb` might not be in your PATH on Windows, here are several ways to create the database:

### Method 1: Using psql (Recommended)

1. Open PowerShell or Command Prompt
2. Navigate to PostgreSQL bin directory (if not in PATH):
   ```powershell
   cd "C:\Program Files\PostgreSQL\15\bin"
   ```
   (Adjust version number - 15, 14, 13, etc. - to match your installation)

3. Create the database:
   ```powershell
   .\psql.exe -U postgres -c "CREATE DATABASE theratrack;"
   ```
   You'll be prompted for the postgres user password.

### Method 2: Add PostgreSQL to PATH

1. Find your PostgreSQL installation (usually `C:\Program Files\PostgreSQL\15\bin`)
2. Add it to your system PATH:
   - Open "Environment Variables" in Windows Settings
   - Edit "Path" variable
   - Add: `C:\Program Files\PostgreSQL\15\bin`
   - Restart your terminal
3. Then you can use:
   ```powershell
   createdb -U postgres theratrack
   ```

### Method 3: Using pgAdmin (GUI - Easiest)

1. Open pgAdmin 4
2. Connect to your PostgreSQL server (enter password if prompted)
3. Expand "Servers" → Your server → "Databases"
4. Right-click "Databases" → "Create" → "Database..."
5. Enter:
   - **Name**: `theratrack`
   - Click "Save"

### Method 4: Using Python (If psycopg2 is installed)

Create a temporary script `create_db.py`:
```python
import psycopg2
from psycopg2.extensions import ISOLATION_LEVEL_AUTOCOMMIT

# Connect to default postgres database
conn = psycopg2.connect(
    host="localhost",
    database="postgres",
    user="postgres",
    password="your_password"
)
conn.set_isolation_level(ISOLATION_LEVEL_AUTOCOMMIT)

cursor = conn.cursor()
cursor.execute("CREATE DATABASE theratrack")
cursor.close()
conn.close()
print("Database 'theratrack' created successfully!")
```

Run it:
```powershell
python create_db.py
```

## Verifying Database Creation

Check if the database was created:
```powershell
psql -U postgres -l
```

Or in pgAdmin, refresh and you should see "theratrack" in the databases list.

## Common Issues

**"psql: command not found"**
- PostgreSQL bin directory is not in PATH
- Use full path: `"C:\Program Files\PostgreSQL\15\bin\psql.exe" -U postgres`

**"password authentication failed"**
- Check your PostgreSQL password
- Default user is usually `postgres`
- You might need to reset the password in pgAdmin

**"database already exists"**
- The database is already created, you can proceed
- Or drop it first: `DROP DATABASE theratrack;`

## Next Steps

After creating the database:
1. Make sure your `.env` file has the correct `DB_URL`
2. Run the database initialization:
   ```powershell
   python -m app.db.database
   ```
3. Start the server:
   ```powershell
   uvicorn app.main:app --reload
   ```

