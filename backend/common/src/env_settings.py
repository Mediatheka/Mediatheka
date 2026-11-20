"""
Functionality:
- read and write application config backed by ES
- encapsulate persistence of application properties
"""

from os import environ, path

try:
    from dotenv import load_dotenv

    print("loading local dotenv")
    load_dotenv(".env")
except ModuleNotFoundError:
    pass


def get_password_from_file(env_var_name) -> str:
    """get password from file"""

    env_var_file: str = env_var_name + "_FILE"

    env_var_name_val = environ.get(env_var_name)
    env_var_path_val = environ.get(env_var_file)

    if env_var_name_val is not None:
        return str(env_var_name_val)

    if env_var_path_val is None:
        print(f"either {env_var_name} or {env_var_file} must be set")
        return ""

    is_path = path.isfile(env_var_path_val)
    if not is_path:
        print(f"{env_var_path_val} is not a path")
        return ""

    with open(env_var_path_val, "r", encoding="utf-8") as f:
        file_content = f.read().strip()

    return file_content


class EnvironmentSettings:
    """
    Handle settings for the application that are driven from the environment.
    These will not change when the user is using the application.
    These settings are only provided only on startup.
    """

    DISABLE_STATIC_AUTH: bool = bool(environ.get("DISABLE_STATIC_AUTH"))
    TZ: str = str(environ.get("TZ", "UTC"))
    APP_PORT: int = int(environ.get("APP_PORT", False))
    APP_USERNAME: str = str(environ.get("APP_USERNAME"))
    APP_PASSWORD: str = get_password_from_file("APP_PASSWORD")

    # Application Paths
    MEDIA_DIR: str = str(environ.get("APP_MEDIA_DIR", "/youtube"))
    APP_DIR: str = str(environ.get("APP_APP_DIR", "/app"))
    CACHE_DIR: str = str(environ.get("APP_CACHE_DIR", "/cache"))

    # PostgreSQL
    POSTGRES_HOST: str = str(environ.get("POSTGRES_HOST", "postgres"))
    POSTGRES_PORT: int = int(environ.get("POSTGRES_PORT", "5432"))
    POSTGRES_DB: str = str(environ.get("POSTGRES_DB", "youtube_archivar"))
    POSTGRES_USER: str = str(environ.get("POSTGRES_USER", "app"))
    POSTGRES_PASSWORD: str = get_password_from_file("POSTGRES_PASSWORD")

    def get_cache_root(self):
        """get root for web server"""
        if self.CACHE_DIR.startswith("/"):
            return self.CACHE_DIR

        return f"/{self.CACHE_DIR}"

    def get_media_root(self):
        """get root for media folder"""
        if self.MEDIA_DIR.startswith("/"):
            return self.MEDIA_DIR

        return f"/{self.MEDIA_DIR}"

    def print_generic(self):
        """print generic env vars"""
        print(f"""
            TZ: {self.TZ}
            DISABLE_STATIC_AUTH: {self.DISABLE_STATIC_AUTH}
            APP_PORT: {self.APP_PORT}
            APP_USERNAME: {self.APP_USERNAME}
            APP_PASSWORD: *****""")

    def print_paths(self):
        """debug paths set"""
        print(f"""
            MEDIA_DIR: {self.MEDIA_DIR}
            APP_DIR: {self.APP_DIR}
            CACHE_DIR: {self.CACHE_DIR}""")

    def print_postgres_conf(self):
        """debug database endpoint without password"""
        print(f"""
            POSTGRES_HOST: {self.POSTGRES_HOST}
            POSTGRES_PORT: {self.POSTGRES_PORT}
            POSTGRES_DB: {self.POSTGRES_DB}
            POSTGRES_USER: {self.POSTGRES_USER}
            POSTGRES_PASSWORD: *****""")

    def print_all(self):
        """print all"""
        self.print_generic()
        self.print_paths()
        self.print_postgres_conf()
