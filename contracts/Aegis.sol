// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

/// @title AEGIS — LiteForge Duel Arena game token (LitVM LiteForge testnet, chain 4441)
/// @notice Fixed-supply ERC-20. Total supply is exactly 10,000,000,000 AEGIS,
///         minted ONCE in the constructor to the treasury wallet. There is
///         NO mint function and no way to create new tokens after deployment
///         (owner decision, 17 Dec 2026: "supply tetap 10B, tidak ada mint
///         baru"). There is also NO pause, blacklist, drain, or owner
///         function that can touch player balances — this contract has no
///         owner at all. The only supply-reducing action is burn(), which
///         can only burn the caller's own tokens.
///
/// @dev Planned allocation of the 10B supply (recorded for transparency;
///      on testnet the full supply starts in the test treasury wallet and
///      pool distribution happens in a later stage):
///        40% ecosystem / player rewards pool  (4,000,000,000)
///        25% prediction pool                  (2,500,000,000)
///        15% liquidity (locked)               (1,500,000,000)
///        10% treasury reserve                 (1,000,000,000)
///        10% team/dev (vesting, locked)       (1,000,000,000)
///      AEGIS circulates inside the game: prediction stakes/payouts,
///      premium gacha, combine and marketplace fees recycle back to the
///      pools. Burning a UR NFT in-game pays 10,000 AEGIS from the
///      ecosystem pool (server-verified, one claim per tokenId).
contract Aegis {
    string public name = "Aegis";
    string public symbol = "AEGIS";
    uint8 public decimals = 18;

    /// @notice Fixed total supply: 10 billion AEGIS. Can only ever decrease
    ///         via burn(); it can never increase.
    uint256 public totalSupply;

    mapping(address => uint256) private _balances;
    mapping(address => mapping(address => uint256)) private _allowances;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event Burn(address indexed from, uint256 value);

    /// @param treasury Wallet receiving the full fixed supply at deployment.
    constructor(address treasury) {
        require(treasury != address(0), "zero treasury");
        uint256 supply = 10_000_000_000 * 10 ** uint256(decimals);
        totalSupply = supply;
        _balances[treasury] = supply;
        emit Transfer(address(0), treasury, supply);
    }

    function balanceOf(address account) public view returns (uint256) {
        return _balances[account];
    }

    function allowance(address owner, address spender) public view returns (uint256) {
        return _allowances[owner][spender];
    }

    function transfer(address to, uint256 value) public returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) public returns (bool) {
        require(spender != address(0), "zero spender");
        _allowances[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) public returns (bool) {
        uint256 allowed = _allowances[from][msg.sender];
        require(allowed >= value, "allowance exceeded");
        if (allowed != type(uint256).max) {
            _allowances[from][msg.sender] = allowed - value;
        }
        _transfer(from, to, value);
        return true;
    }

    /// @notice Burn your own AEGIS. Reduces totalSupply permanently.
    ///         Nobody can burn anyone else's tokens.
    function burn(uint256 value) public returns (bool) {
        require(_balances[msg.sender] >= value, "insufficient balance");
        _balances[msg.sender] -= value;
        totalSupply -= value;
        emit Transfer(msg.sender, address(0), value);
        emit Burn(msg.sender, value);
        return true;
    }

    function _transfer(address from, address to, uint256 value) internal {
        require(to != address(0), "zero recipient");
        require(_balances[from] >= value, "insufficient balance");
        _balances[from] -= value;
        _balances[to] += value;
        emit Transfer(from, to, value);
    }
}
